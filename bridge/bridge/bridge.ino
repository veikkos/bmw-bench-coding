// Diagnostic bridge for the gateway stand-in in gateway/.
// Teensy 4.x with FlexCAN (CAN1) or a Longan Serial CAN module (Serial1), or
// Pro Micro (ATmega32U4) + MCP2515 (8 MHz, CS pin 10).
//
// PC side, USB serial frames: A5 | lenHi lenLo | type | payload | xor(lenHi..payload)
//   PC -> bridge  0x01 HELLO  (empty)              bridge answers HELLO "GWB2"
//                 0x06 CONFIG bitrate, frames...   starts CAN, bridge answers CONFIG status
//                 0x02 REQ    addr, request...     one diagnostic request to a CAN address
//   bridge -> PC  0x03 RESP   src, answer...       every complete message from 0x6xx with F1 in byte 0
//                 0x04 ERR    code, addr           ISO-TP failure, see enum Err
//                 0x05 LOG    ascii
//                 0x06 CONFIG status               0 = CAN running, else enum CfgStatus
// CONFIG: bitrate 1 = 100 kbit/s, 5 = 500 kbit/s, then up to MAX_PERIODIC keep-awake frames of
// 16 bytes each: idHi idLo periodHi periodLo len flags crcXor ctrByte data[8].
// flags bit 0: CRC-8 (poly 1D, init FF) over bytes 1..len-1 into byte 0, xor crcXor.
// flags bits 1-2: counter in byte ctrByte, 1 = low nibble 0..14, 2 = whole byte +1.
// The CAN controller stays off until the first CONFIG, so the bridge never drives a bus at the
// wrong bitrate.
// CAN side, BMW addressing on ISO-TP: request on 0x6F1 with the target address in byte 0,
// answer on 0x600 + source with F1 in byte 0, 6 data bytes per single/consecutive frame.
// The bridge never sends diagnostics on its own.

#define MAX_MSG 512
#define N_TIMEOUT_MS 1000
#define MAX_PERIODIC 8
#define CFG_FRAME_BYTES 16

enum FrameType : uint8_t { T_HELLO = 1, T_REQ = 2, T_RESP = 3, T_ERR = 4, T_LOG = 5, T_CONFIG = 6 };
enum Err : uint8_t { E_FC_TIMEOUT = 1, E_CF_TIMEOUT = 2, E_TOO_LONG = 3, E_BAD_SEQ = 4,
                     E_BUSY = 5, E_TX_FAIL = 6, E_FC_ABORT = 7, E_NOT_CONFIGURED = 8 };
enum CfgStatus : uint8_t { C_OK = 0, C_BAD_LENGTH = 1, C_BAD_BITRATE = 2, C_CAN_INIT = 3, C_BUSY = 4 };

// ---- PC link -------------------------------------------------------------------------------

static void pcSendFrame(uint8_t type, uint8_t first, bool hasFirst, const uint8_t* data, uint16_t len) {
    uint16_t total = len + (hasFirst ? 1 : 0);
    uint8_t hdr[4] = {0xA5, (uint8_t)(total >> 8), (uint8_t)total, type};
    uint8_t x = hdr[1] ^ hdr[2] ^ hdr[3];
    Serial.write(hdr, 4);
    if (hasFirst) { Serial.write(first); x ^= first; }
    for (uint16_t i = 0; i < len; ++i) x ^= data[i];
    if (len) Serial.write(data, len);
    Serial.write(x);
}

static void pcErr(uint8_t code, uint8_t addr) {
    uint8_t p[2] = {code, addr};
    pcSendFrame(T_ERR, 0, false, p, 2);
}

static void pcLog(const char* s) {
    pcSendFrame(T_LOG, 0, false, (const uint8_t*)s, strlen(s));
}

// ---- CAN controller ------------------------------------------------------------------------
// canBegin starts the controller at 100 or 500 kbit/s. canRead returns only 0x600-0x6FF frames
// so long answers are not lost among the cluster's own traffic.
// The backend comes from can_backend.h, which bridge/build.ps1 writes (-Can).

#include "can_backend.h"

#if defined(CAN_BACKEND_FLEXCAN) && defined(__IMXRT1062__)
// Teensy 4.x built-in FlexCAN with an external transceiver, CAN1 = pins 22 (TX) / 23 (RX)
#include <FlexCAN_T4.h>
#ifndef FLEXCAN_BUS
#define FLEXCAN_BUS CAN1
#endif
#define FC_STMIN 0
static FlexCAN_T4<FLEXCAN_BUS, RX_SIZE_256, TX_SIZE_16> s_can;

static bool canBegin(uint16_t kbps) {
    s_can.begin();
    s_can.setBaudRate((uint32_t)kbps * 1000);
    return true;
}

static bool canTx(uint16_t id, const uint8_t* data, uint8_t len = 8) {
    CAN_message_t m;
    m.id = id;
    m.len = len;
    memcpy(m.buf, data, len);
    return s_can.write(m) > 0;
}

static bool canRead(uint32_t& id, uint8_t& len, uint8_t* buf) {
    CAN_message_t m;
    while (s_can.read(m)) {
        if (m.flags.extended || (m.id & 0x700) != 0x600) continue;
        id = m.id;
        len = m.len;
        memcpy(buf, m.buf, 8);
        return true;
    }
    return false;
}

#elif defined(CAN_BACKEND_SERIALCAN) && defined(__IMXRT1062__)
// Longan Serial CAN Bus module on Serial1 (Teensy pins 0 RX / 1 TX) at 115200 baud. The module
// keeps its CAN bitrate itself (100 kbit/s for K-CAN). Always 8 data bytes. To the module, 14 bytes:
// id (4, big-endian) | extended | remote | data[8]. From the module, 12 bytes: id (4) | data[8].
#define CAN_SERIAL Serial1
#define SERIAL_TX_FRAME 14
#define SERIAL_FRAME 12
#define SERIAL_CAN_KBPS 100
// One CAN frame takes longer on the 115200 baud link than on the bus, so the cluster is asked
// to space its consecutive frames
#define FC_STMIN 3
// and ours are spaced too: sent back-to-back, the module sometimes drops one of a long write
#define TX_STMIN_MIN 3
static uint8_t s_sbuf[SERIAL_FRAME];
static uint8_t s_sfill;

static bool canBegin(uint16_t kbps) {
    if (kbps != SERIAL_CAN_KBPS) return false;
    CAN_SERIAL.begin(115200);
    s_sfill = 0;
    return true;
}

static bool canTx(uint16_t id, const uint8_t* data, uint8_t len = 8) {
    uint8_t f[SERIAL_TX_FRAME] = {0, 0, (uint8_t)(id >> 8), (uint8_t)id, 0, 0};
    memcpy(&f[6], data, len);
    return CAN_SERIAL.write(f, SERIAL_TX_FRAME) == SERIAL_TX_FRAME;
}

// The stream has no sync byte: a window of the last 12 bytes is matched against the shape of a
// diagnostic answer (standard id 0x6xx, F1 in data byte 0).
static bool canRead(uint32_t& id, uint8_t& len, uint8_t* buf) {
    while (CAN_SERIAL.available()) {
        if (s_sfill == SERIAL_FRAME) {
            memmove(s_sbuf, s_sbuf + 1, SERIAL_FRAME - 1);
            s_sfill--;
        }
        s_sbuf[s_sfill++] = CAN_SERIAL.read();
        if (s_sfill < SERIAL_FRAME) continue;
        if (s_sbuf[0] || s_sbuf[1] || (s_sbuf[2] & 0xF8)) continue;
        id = ((uint32_t)s_sbuf[2] << 8) | s_sbuf[3];
        if ((id & 0x700) != 0x600 || id == 0x6F1 || s_sbuf[4] != 0xF1) continue;
        len = 8;
        memcpy(buf, &s_sbuf[4], 8);
        s_sfill = 0;
        return true;
    }
    return false;
}

#elif defined(CAN_BACKEND_MCP2515) && defined(__AVR_ATmega32U4__)
// Pro Micro + MCP2515 (8 MHz crystal, CS pin 10)
#include <SPI.h>
#include <mcp_can.h>
#define CS_PIN 10
// The MCP2515 holds two received frames. The F40 sends consecutive frames back-to-back, which
// overruns it while we send a frame of our own, so the cluster is asked to space them.
#define FC_STMIN 3
static MCP_CAN s_can(CS_PIN);

static bool canBegin(uint16_t kbps) {
    if (s_can.begin(MCP_STDEXT, kbps == 100 ? CAN_100KBPS : CAN_500KBPS, MCP_8MHZ) != CAN_OK) return false;
    s_can.init_Mask(0, 0, 0x07000000);
    s_can.init_Mask(1, 0, 0x07000000);
    for (uint8_t i = 0; i < 6; ++i) s_can.init_Filt(i, 0, 0x06000000);
    s_can.setMode(MCP_NORMAL);
    return true;
}

static bool canTx(uint16_t id, const uint8_t* data, uint8_t len = 8) {
    return s_can.sendMsgBuf(id, 0, len, (byte*)data) == CAN_OK;
}

static bool canRead(uint32_t& id, uint8_t& len, uint8_t* buf) {
    if (s_can.checkReceive() != CAN_MSGAVAIL) return false;
    unsigned long rid;
    s_can.readMsgBuf(&rid, &len, buf);
    id = rid & 0x1FFFFFFF;
    return true;
}

#else
#error "unsupported board/backend: Teensy 4.x with flexcan or serialcan, Pro Micro with mcp2515"
#endif

#ifndef TX_STMIN_MIN
#define TX_STMIN_MIN 0  // least gap (ms) between our consecutive frames, whatever the ECU allows
#endif

static uint8_t crc8(const uint8_t* data, uint8_t len, uint8_t xor_out) {
    uint8_t crc = 0xFF;
    for (uint8_t i = 0; i < len; ++i) {
        crc ^= data[i];
        for (uint8_t b = 0; b < 8; ++b) crc = (crc & 0x80) ? (uint8_t)((crc << 1) ^ 0x1D) : (uint8_t)(crc << 1);
    }
    return crc ^ xor_out;
}

// ---- Keep-awake frames ---------------------------------------------------------------------

// The frame set comes from the PC in CONFIG (gateway/lib/cars.js)

enum PeriodicFlags : uint8_t { F_CRC = 0x01, F_CTR_MASK = 0x06, F_CTR_NIBBLE = 0x02, F_CTR_BYTE = 0x04 };

struct Periodic {
    uint16_t id;
    uint16_t period_ms;
    uint8_t len;
    uint8_t flags;
    uint8_t crc_xor;
    uint8_t ctr_byte;
    uint8_t ctr;
    uint8_t data[8];
    uint32_t last;
};

static Periodic s_periodic[MAX_PERIODIC];
static uint8_t s_nPeriodic;
static bool s_configured;

// Sends at most one frame per call, so that received frames are read in between
static void sendPeriodic(uint32_t now) {
    for (uint8_t i = 0; i < s_nPeriodic; ++i) {
        Periodic& p = s_periodic[i];
        if (now - p.last < p.period_ms) continue;
        p.last = now;
        uint8_t ctrMode = p.flags & F_CTR_MASK;
        if (ctrMode == F_CTR_NIBBLE) {
            p.data[p.ctr_byte] = (p.data[p.ctr_byte] & 0xF0) | p.ctr;
            p.ctr = (p.ctr + 1) % 15;
        } else if (ctrMode == F_CTR_BYTE) {
            p.data[p.ctr_byte]++;
        }
        if (p.flags & F_CRC) p.data[0] = crc8(&p.data[1], p.len - 1, p.crc_xor);
        canTx(p.id, p.data, p.len);
        return;
    }
}

// ---- ISO-TP send ---------------------------------------------------------------------------

enum TxState : uint8_t { TX_IDLE, TX_WAIT_FC, TX_SEND_CF };
static uint8_t s_txBuf[MAX_MSG];
static uint16_t s_txLen, s_txPos;
static uint8_t s_txAddr, s_txSeq, s_txBs, s_txBsCount, s_txStmin;
static TxState s_txState = TX_IDLE;
static uint32_t s_txTimer;

static void txFail(uint8_t code) {
    pcErr(code, s_txAddr);
    s_txState = TX_IDLE;
}

static void txStart() {
    uint8_t f[8] = {0};
    f[0] = s_txAddr;
    if (s_txLen <= 6) {
        f[1] = s_txLen;
        memcpy(&f[2], s_txBuf, s_txLen);
        if (!canTx(0x6F1, f)) txFail(E_TX_FAIL);
        s_txState = TX_IDLE;
        return;
    }
    if (s_txAddr == 0xDF) { txFail(E_TOO_LONG); return; }  // functional requests are single frame
    f[1] = 0x10 | (s_txLen >> 8);
    f[2] = s_txLen & 0xFF;
    memcpy(&f[3], s_txBuf, 5);
    s_txPos = 5;
    s_txSeq = 1;
    if (!canTx(0x6F1, f)) { txFail(E_TX_FAIL); return; }
    s_txState = TX_WAIT_FC;
    s_txTimer = millis();
}

static void txOnFlowControl(const uint8_t* d) {
    if (s_txState != TX_WAIT_FC) return;
    uint8_t status = d[1] & 0x0F;
    if (status == 1) { s_txTimer = millis(); return; }  // wait
    if (status != 0) { txFail(E_FC_ABORT); return; }
    s_txBs = d[2];
    s_txBsCount = 0;
    s_txStmin = d[3] <= 0x7F ? d[3] : 1;  // F1-F9 = 100-900 us, round up to 1 ms
    if (s_txStmin < TX_STMIN_MIN) s_txStmin = TX_STMIN_MIN;
    s_txState = TX_SEND_CF;
    s_txTimer = millis() - s_txStmin;     // first CF right away
}

static void txPoll(uint32_t now) {
    if (s_txState == TX_WAIT_FC) {
        if (now - s_txTimer > N_TIMEOUT_MS) txFail(E_FC_TIMEOUT);
        return;
    }
    if (s_txState != TX_SEND_CF || now - s_txTimer < s_txStmin) return;
    uint8_t f[8] = {0};
    f[0] = s_txAddr;
    f[1] = 0x20 | (s_txSeq & 0x0F);
    uint16_t n = s_txLen - s_txPos;
    if (n > 6) n = 6;
    memcpy(&f[2], &s_txBuf[s_txPos], n);
    if (!canTx(0x6F1, f)) { txFail(E_TX_FAIL); return; }
    s_txPos += n;
    s_txSeq++;
    s_txTimer = now;
    if (s_txPos >= s_txLen) { s_txState = TX_IDLE; return; }
    if (s_txBs && ++s_txBsCount >= s_txBs) {
        s_txState = TX_WAIT_FC;
        s_txTimer = now;
    }
}

// ---- ISO-TP receive ------------------------------------------------------------------------

static uint8_t s_rxBuf[MAX_MSG];
static uint16_t s_rxLen, s_rxPos;
static uint8_t s_rxSrc, s_rxSeq;
static bool s_rxActive;
static uint32_t s_rxTimer;

static void rxOnFrame(uint8_t src, const uint8_t* d, uint8_t len) {
    if (len < 2) return;
    uint8_t pci = d[1] >> 4;
    if (pci == 0) {  // single frame
        uint8_t n = d[1] & 0x0F;
        if (n == 0 || n > 6 || n + 2 > len) return;
        pcSendFrame(T_RESP, src, true, &d[2], n);
    } else if (pci == 1) {  // first frame
        uint16_t total = ((uint16_t)(d[1] & 0x0F) << 8) | d[2];
        uint8_t fc[8] = {src, 0x30, 0x00, FC_STMIN, 0, 0, 0, 0};
        if (total > MAX_MSG) {
            fc[1] = 0x32;  // overflow
            canTx(0x6F1, fc);
            pcErr(E_TOO_LONG, src);
            s_rxActive = false;
            return;
        }
        s_rxSrc = src;
        s_rxLen = total;
        memcpy(s_rxBuf, &d[3], 5);
        s_rxPos = 5;
        s_rxSeq = 1;
        s_rxActive = true;
        s_rxTimer = millis();
        canTx(0x6F1, fc);
    } else if (pci == 2) {  // consecutive frame
        if (!s_rxActive || src != s_rxSrc) return;
        if ((d[1] & 0x0F) != (s_rxSeq & 0x0F)) {
            pcErr(E_BAD_SEQ, src);
            s_rxActive = false;
            return;
        }
        uint16_t n = s_rxLen - s_rxPos;
        if (n > 6) n = 6;
        memcpy(&s_rxBuf[s_rxPos], &d[2], n);
        s_rxPos += n;
        s_rxSeq++;
        s_rxTimer = millis();
        if (s_rxPos >= s_rxLen) {
            s_rxActive = false;
            pcSendFrame(T_RESP, src, true, s_rxBuf, s_rxLen);
        }
    } else if (pci == 3) {  // flow control for our request
        if (src == s_txAddr) txOnFlowControl(d);
    }
}

static void rxPoll(uint32_t now) {
    if (s_rxActive && now - s_rxTimer > N_TIMEOUT_MS) {
        s_rxActive = false;
        pcErr(E_CF_TIMEOUT, s_rxSrc);
    }
}

static void canPoll() {
    uint32_t id;
    uint8_t len, buf[8];
    while (canRead(id, len, buf)) {
        if ((id & 0x700) == 0x600 && id != 0x6F1 && len >= 2 && buf[0] == 0xF1) {
            rxOnFrame((uint8_t)(id & 0xFF), buf, len);
        }
    }
}

// ---- CONFIG --------------------------------------------------------------------------------

// bitrate code, then the frame records (already in s_txBuf)
static uint8_t applyConfig(uint8_t bitrate, const uint8_t* recs, uint16_t recLen) {
    uint16_t kbps;
    if (bitrate == 1) kbps = 100;
    else if (bitrate == 5) kbps = 500;
    else return C_BAD_BITRATE;
    if (recLen % CFG_FRAME_BYTES || recLen / CFG_FRAME_BYTES > MAX_PERIODIC) return C_BAD_LENGTH;

    s_configured = false;
    s_nPeriodic = 0;
    s_rxActive = false;
    if (!canBegin(kbps)) return C_CAN_INIT;

    uint32_t now = millis();
    for (uint16_t off = 0; off < recLen; off += CFG_FRAME_BYTES) {
        const uint8_t* r = &recs[off];
        Periodic& p = s_periodic[s_nPeriodic];
        p.id = ((uint16_t)r[0] << 8) | r[1];
        p.period_ms = ((uint16_t)r[2] << 8) | r[3];
        p.len = r[4] > 8 ? 8 : r[4];
        p.flags = r[5];
        p.crc_xor = r[6];
        p.ctr_byte = r[7];
        if (p.ctr_byte >= p.len) p.flags &= ~F_CTR_MASK;
        p.ctr = 0;
        memcpy(p.data, &r[8], 8);
        p.last = now - p.period_ms;  // first send right away
        if (p.period_ms) s_nPeriodic++;
    }
    s_configured = true;
    return C_OK;
}

// ---- PC frame parser (REQ and CONFIG payloads go straight into the send buffer) ------------

enum PcState : uint8_t { P_SYNC, P_LEN_HI, P_LEN_LO, P_TYPE, P_PAYLOAD, P_CHECK };
static PcState s_pc = P_SYNC;
static uint16_t s_pcLen, s_pcPos;
static uint8_t s_pcType, s_pcX, s_pcAddr;
static bool s_pcDiscard;

static void pcOnFrame() {
    if (s_pcType == T_HELLO) {
        pcSendFrame(T_HELLO, 0, false, (const uint8_t*)"GWB2", 4);
    } else if (s_pcType == T_CONFIG) {
        uint8_t st = s_pcDiscard ? (s_pcLen > MAX_MSG ? C_BAD_LENGTH : C_BUSY)
                   : s_pcLen < 1 ? C_BAD_LENGTH
                   : applyConfig(s_pcAddr, s_txBuf, s_pcLen - 1);
        pcSendFrame(T_CONFIG, 0, false, &st, 1);
    } else if (s_pcType == T_REQ) {
        if (s_pcDiscard) { pcErr(s_pcLen > MAX_MSG ? E_TOO_LONG : E_BUSY, s_pcAddr); return; }
        if (!s_configured) { pcErr(E_NOT_CONFIGURED, s_pcAddr); return; }
        if (s_pcLen < 2) return;
        s_txAddr = s_pcAddr;
        s_txLen = s_pcLen - 1;
        txStart();
    }
}

static void pcPoll() {
    while (Serial.available()) {
        uint8_t b = Serial.read();
        switch (s_pc) {
        case P_SYNC:
            if (b == 0xA5) s_pc = P_LEN_HI;
            break;
        case P_LEN_HI:
            s_pcLen = (uint16_t)b << 8; s_pcX = b; s_pc = P_LEN_LO;
            break;
        case P_LEN_LO:
            s_pcLen |= b; s_pcX ^= b; s_pc = P_TYPE;
            break;
        case P_TYPE:
            s_pcType = b; s_pcX ^= b; s_pcPos = 0;
            // A request or config while a request is still being sent, or one too big, is
            // read and dropped (both use the send buffer)
            s_pcDiscard = (b == T_REQ || b == T_CONFIG) && (s_txState != TX_IDLE || s_pcLen > MAX_MSG + 1);
            s_pc = s_pcLen ? P_PAYLOAD : P_CHECK;
            break;
        case P_PAYLOAD:
            s_pcX ^= b;
            if (s_pcType == T_REQ || s_pcType == T_CONFIG) {
                if (s_pcPos == 0) s_pcAddr = b;
                else if (!s_pcDiscard) s_txBuf[s_pcPos - 1] = b;
            }
            if (++s_pcPos >= s_pcLen) s_pc = P_CHECK;
            break;
        case P_CHECK:
            if (b == s_pcX) pcOnFrame();
            else pcLog("bad checksum from PC");
            s_pc = P_SYNC;
            break;
        }
    }
}

// ---- Main ----------------------------------------------------------------------------------

void setup() {
    Serial.begin(115200);
    pcSendFrame(T_HELLO, 0, false, (const uint8_t*)"GWB2", 4);
}

void loop() {
    // Timers are set inside canPoll/pcPoll, so each poll reads the clock after them
    // (a stale "now" would make now - timer wrap around to a huge value)
    pcPoll();
    if (!s_configured) return;
    canPoll();
    txPoll(millis());
    rxPoll(millis());
    sendPeriodic(millis());
}
