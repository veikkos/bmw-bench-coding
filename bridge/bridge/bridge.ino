// Diagnostic bridge for the E-Sys gateway stand-in (docs/DESIGN.md).
// Pro Micro (ATmega32U4) + MCP2515 (8 MHz crystal, CS pin 10), 500 kbit/s.
//
// PC side, USB serial frames: A5 | lenHi lenLo | type | payload | xor(lenHi..payload)
//   PC -> bridge  0x01 HELLO (empty)        bridge answers HELLO "GWB1"
//                 0x02 REQ   addr, uds...   one UDS request to a CAN diagnostic address
//   bridge -> PC  0x03 RESP  src, uds...    every complete message from 0x6xx with F1 in byte 0
//                 0x04 ERR   code, addr     ISO-TP failure, see enum Err
//                 0x05 LOG   ascii
// CAN side, BMW addressing on ISO-TP: request on 0x6F1 with the target address in byte 0,
// answer on 0x600 + source with F1 in byte 0, 6 data bytes per single/consecutive frame.
// The bridge never sends UDS on its own. It keeps the cluster awake with 0x12F and 0x510.

#include <SPI.h>
#include <mcp_can.h>

#define CS_PIN 10
#define MAX_MSG 512
#define N_TIMEOUT_MS 1000

static MCP_CAN CAN(CS_PIN);

enum FrameType : uint8_t { T_HELLO = 1, T_REQ = 2, T_RESP = 3, T_ERR = 4, T_LOG = 5 };
enum Err : uint8_t { E_FC_TIMEOUT = 1, E_CF_TIMEOUT = 2, E_TOO_LONG = 3, E_BAD_SEQ = 4,
                     E_BUSY = 5, E_TX_FAIL = 6, E_FC_ABORT = 7 };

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

// ---- CAN -----------------------------------------------------------------------------------

static bool canTx(uint16_t id, const uint8_t* data, uint8_t len = 8) {
    return CAN.sendMsgBuf(id, 0, len, (byte*)data) == CAN_OK;
}

static uint8_t crc8(const uint8_t* data, uint8_t len, uint8_t xor_out) {
    uint8_t crc = 0xFF;
    for (uint8_t i = 0; i < len; ++i) {
        crc ^= data[i];
        for (uint8_t b = 0; b < 8; ++b) crc = (crc & 0x80) ? (uint8_t)((crc << 1) ^ 0x1D) : (uint8_t)(crc << 1);
    }
    return crc ^ xor_out;
}

// ---- Keep-awake frames ---------------------------------------------------------------------

struct Periodic {
    uint16_t id;
    uint16_t period_ms;
    uint8_t len;
    uint8_t data[8];
    int16_t crc_xor;   // -1: no CRC, else CRC-8 over bytes 1..len-1 into byte 0
    int8_t ctr_byte;   // -1: no counter, else low nibble counts 0..14
    uint8_t ctr;
    uint32_t last;
};

static Periodic s_periodic[] = {
    // Terminal status KL15 (canSendIgnitionFrame)
    {0x12F, 100, 8, {0x00, 0x80, 0x8A, 0xDD, 0xF1, 0x01, 0x30, 0x06}, 0x44, 1, 0, 0},
    // Gateway network management (canSendNetworkManagement)
    {0x510, 500, 8, {0x00, 0x00, 0x00, 0x00, 0xFF, 0xFF, 0x00, 0x10}, -1, -1, 0, 0},
    // Parked car: without these the cluster refuses the coding session (10 41 -> 7F 10 22).
    // Speed 0, stationary (canSendSpeed)
    {0x1A1, 100, 5, {0x00, 0xC0, 0x00, 0x00, 0x81}, 0xA9, 1, 0, 0},
    // Gear P (canSendGearboxData)
    {0x3FD, 100, 5, {0x00, 0x00, 0x20, 0xFC, 0xFF}, 0xD6, 1, 0, 0},
    // Engine speed 0 (canSendRPM)
    {0x0F3, 100, 8, {0x00, 0x00, 0x00, 0xC0, 0xF0, 0xFF, 0xFF, 0xFF}, 0x7A, 1, 0, 0},
    // Vehicle state (canSendVehicleState)
    {0x3A0, 200, 8, {0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00}, -1, -1, 0, 0},
    // Gateway alive (0x0C0)
    {0x0C0, 200, 2, {0xF0, 0xFF}, -1, 0, 0, 0},
};

static void sendPeriodic(uint32_t now) {
    for (auto& p : s_periodic) {
        if (now - p.last < p.period_ms) continue;
        p.last = now;
        if (p.ctr_byte >= 0) {
            p.data[p.ctr_byte] = (p.data[p.ctr_byte] & 0xF0) | p.ctr;
            p.ctr = (p.ctr + 1) % 15;
        }
        if (p.crc_xor >= 0) p.data[0] = crc8(&p.data[1], p.len - 1, (uint8_t)p.crc_xor);
        canTx(p.id, p.data, p.len);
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
        uint8_t fc[8] = {src, 0x30, 0x00, 0x00, 0, 0, 0, 0};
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
    unsigned long id;
    uint8_t len, buf[8];
    while (CAN_MSGAVAIL == CAN.checkReceive()) {
        CAN.readMsgBuf(&id, &len, buf);
        id &= 0x1FFFFFFF;
        if ((id & 0x700) == 0x600 && id != 0x6F1 && len >= 2 && buf[0] == 0xF1) {
            rxOnFrame((uint8_t)(id & 0xFF), buf, len);
        }
    }
}

// ---- PC frame parser (REQ payload goes straight into the send buffer) ----------------------

enum PcState : uint8_t { P_SYNC, P_LEN_HI, P_LEN_LO, P_TYPE, P_PAYLOAD, P_CHECK };
static PcState s_pc = P_SYNC;
static uint16_t s_pcLen, s_pcPos;
static uint8_t s_pcType, s_pcX, s_pcAddr;
static bool s_pcDiscard;

static void pcOnFrame() {
    if (s_pcType == T_HELLO) {
        pcSendFrame(T_HELLO, 0, false, (const uint8_t*)"GWB1", 4);
    } else if (s_pcType == T_REQ) {
        if (s_pcDiscard) { pcErr(s_pcLen > MAX_MSG ? E_TOO_LONG : E_BUSY, s_pcAddr); return; }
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
            // A new request while one is still being sent, or one too big, is read and dropped
            s_pcDiscard = (b == T_REQ) && (s_txState != TX_IDLE || s_pcLen > MAX_MSG + 1);
            s_pc = s_pcLen ? P_PAYLOAD : P_CHECK;
            break;
        case P_PAYLOAD:
            s_pcX ^= b;
            if (s_pcType == T_REQ) {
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
    while (CAN_OK != CAN.begin(MCP_STDEXT, CAN_500KBPS, MCP_8MHZ)) delay(100);
    // Accept only 0x600-0x6FF so long answers are not lost among the cluster's own frames
    CAN.init_Mask(0, 0, 0x07000000);
    CAN.init_Mask(1, 0, 0x07000000);
    for (uint8_t i = 0; i < 6; ++i) CAN.init_Filt(i, 0, 0x06000000);
    CAN.setMode(MCP_NORMAL);
    pcSendFrame(T_HELLO, 0, false, (const uint8_t*)"GWB1", 4);
}

void loop() {
    // Timers are set inside canPoll/pcPoll, so each poll reads the clock after them
    // (a stale "now" would make now - timer wrap around to a huge value)
    canPoll();
    pcPoll();
    txPoll(millis());
    rxPoll(millis());
    sendPeriodic(millis());
}
