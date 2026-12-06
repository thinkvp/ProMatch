#include "lut_engine.h"

#include <algorithm>
#include <cctype>
#include <cmath>
#include <cstdarg>
#include <ctime>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <mutex>
#include <thread>

#ifdef _WIN32
#include <sys/stat.h>
#include <sys/types.h>
#include <windows.h>
#include <shlobj.h>
#else
#include <sys/stat.h>
#endif

namespace pm {

// ------------------------------------------------------------------ parsing

static bool startsWith(const char* s, const char* prefix) {
    return std::strncmp(s, prefix, std::strlen(prefix)) == 0;
}

// Numbers are read without the C library (strtof, sscanf's %f): those follow
// the process's locale, and under one with a decimal comma they stop at the
// point. Plain decimals only (sign, digits, point, exponent), as .cube files
// and the panel's text have them. Each reader moves `p` past what it read
// and leaves it alone when there is nothing to read.
static bool isBlank(char c) { return c == ' ' || c == '\t' || c == '\r' || c == '\n'; }

static void skipBlank(const char*& p, const char* end) {
    while (p < end && isBlank(*p)) p++;
}

static bool isDigit(char c) { return c >= '0' && c <= '9'; }

static bool readFloat(const char*& p, const char* end, float& out) {
    const char* s = p;
    bool neg = false;
    if (s < end && (*s == '+' || *s == '-')) neg = *s++ == '-';
    double mant = 0;
    int digits = 0, scale = 0;
    for (; s < end && isDigit(*s); s++, digits++) mant = mant * 10 + (*s - '0');
    if (s < end && *s == '.')
        for (s++; s < end && isDigit(*s); s++, digits++, scale--) mant = mant * 10 + (*s - '0');
    if (!digits) return false;
    if (s < end && (*s == 'e' || *s == 'E')) {
        const char* e = s + 1;
        bool eneg = false;
        if (e < end && (*e == '+' || *e == '-')) eneg = *e++ == '-';
        if (e < end && isDigit(*e)) {
            int ex = 0;
            for (; e < end && isDigit(*e); e++)
                if (ex < 10000) ex = ex * 10 + (*e - '0');
            scale += eneg ? -ex : ex;
            s = e;
        }
    }
    // Powers of ten up to 10^22 are exact doubles, so dividing by one rounds once.
    static const double kPow10[] = {1e0,  1e1,  1e2,  1e3,  1e4,  1e5,  1e6,  1e7,  1e8,  1e9,  1e10, 1e11,
                                    1e12, 1e13, 1e14, 1e15, 1e16, 1e17, 1e18, 1e19, 1e20, 1e21, 1e22};
    const int a = scale < 0 ? -scale : scale;
    const double pw = a <= 22 ? kPow10[a] : std::pow(10.0, double(a));
    const double v = scale < 0 ? mant / pw : mant * pw;
    out = float(neg ? -v : v);
    p = s;
    return true;
}

static bool readInt(const char*& p, const char* end, long& out) {
    const char* s = p;
    bool neg = false;
    if (s < end && (*s == '+' || *s == '-')) neg = *s++ == '-';
    if (s >= end || !isDigit(*s)) return false;
    long v = 0;
    for (; s < end && isDigit(*s); s++)
        if (v < 100000000) v = v * 10 + (*s - '0');
    out = neg ? -v : v;
    p = s;
    return true;
}

// Up to the next blank; false if there is nothing, or more than `max` characters.
static bool readWord(const char*& p, const char* end, std::string& out, size_t max) {
    const char* s = p;
    while (s < end && !isBlank(*s)) s++;
    if (s == p || size_t(s - p) > max) return false;
    out.assign(p, s);
    p = s;
    return true;
}

bool parseCube(const std::string& text, Lut3D& out, std::string* error) {
    auto fail = [&](const char* msg) {
        if (error) *error = msg;
        return false;
    };
    out = Lut3D();
    std::vector<float> values;
    const char* p = text.c_str();
    const char* end = p + text.size();
    while (p < end) {
        const char* eol = static_cast<const char*>(std::memchr(p, '\n', end - p));
        if (!eol) eol = end;
        const char* s = p;
        while (s < eol && (*s == ' ' || *s == '\t' || *s == '\r')) s++;
        if (s < eol && *s != '#') {
            if (startsWith(s, "LUT_3D_SIZE")) {
                out.size = std::atoi(s + 11);
                if (out.size < 2 || out.size > 256) return fail("LUT_3D_SIZE out of range");
                values.reserve(size_t(out.size) * out.size * out.size * 3);
            } else if (startsWith(s, "DOMAIN_MIN") || startsWith(s, "DOMAIN_MAX")) {
                float* d = s[7] == 'M' && s[8] == 'I' ? out.domainMin : out.domainMax;
                const char* q = s + 10;
                for (int c = 0; c < 3; c++) {
                    skipBlank(q, eol);
                    if (!readFloat(q, eol, d[c])) return fail("bad DOMAIN_MIN/MAX");
                }
            } else if (startsWith(s, "LUT_1D_SIZE")) {
                return fail("1D LUTs are not supported");
            } else if ((*s >= 'A' && *s <= 'Z') || *s == '_') {
                // TITLE, LUT_3D_INPUT_RANGE and other keywords: ignored.
            } else {
                const char* q = s;
                for (int c = 0; c < 3; c++) {
                    float v = 0;
                    skipBlank(q, eol);
                    if (!readFloat(q, eol, v)) return fail("malformed data line");
                    values.push_back(v);
                }
            }
        }
        p = eol + 1;
    }
    if (!out.size) return fail("no LUT_3D_SIZE");
    if (values.size() != size_t(out.size) * out.size * out.size * 3) return fail("wrong number of values");
    for (int c = 0; c < 3; c++)
        if (!(out.domainMax[c] > out.domainMin[c])) return fail("bad DOMAIN_MIN/MAX");
    out.data.swap(values);
    return true;
}

// ------------------------------------------------------------------- lookup

void sampleTetra(const Lut3D& lut, const float in[3], float out[3]) {
    const int s = lut.size;
    const int n = s - 1;
    float f[3];
    int i0[3];
    for (int c = 0; c < 3; c++) {
        float v = (in[c] - lut.domainMin[c]) / (lut.domainMax[c] - lut.domainMin[c]);
        v = v < 0.f ? 0.f : (v > 1.f ? 1.f : v);
        if (!(v == v)) v = 0.f;  // NaN
        float x = shapeUnit(v, lut.shaper[c]) * n;
        int k = int(x);
        if (k > n - 1) k = n - 1;
        i0[c] = k;
        f[c] = x - k;
    }
    const float dr = f[0], dg = f[1], db = f[2];
    const float* d = lut.data.data();
    const size_t sr = 3, sg = size_t(s) * 3, sb = size_t(s) * s * 3;
    const float* c000 = d + i0[2] * sb + i0[1] * sg + i0[0] * sr;
    const float* c111 = c000 + sr + sg + sb;
    const float *a, *b;
    float w0, w1, w2, w3;  // weights of c000, a, b, c111
    if (dr > dg) {
        if (dg > db) {         // r > g > b
            a = c000 + sr; b = c000 + sr + sg;
            w0 = 1 - dr; w1 = dr - dg; w2 = dg - db; w3 = db;
        } else if (dr > db) {  // r > b >= g
            a = c000 + sr; b = c000 + sr + sb;
            w0 = 1 - dr; w1 = dr - db; w2 = db - dg; w3 = dg;
        } else {               // b >= r > g
            a = c000 + sb; b = c000 + sr + sb;
            w0 = 1 - db; w1 = db - dr; w2 = dr - dg; w3 = dg;
        }
    } else {
        if (db > dg) {         // b > g >= r
            a = c000 + sb; b = c000 + sg + sb;
            w0 = 1 - db; w1 = db - dg; w2 = dg - dr; w3 = dr;
        } else if (db > dr) {  // g >= b > r
            a = c000 + sg; b = c000 + sg + sb;
            w0 = 1 - dg; w1 = dg - db; w2 = db - dr; w3 = dr;
        } else {               // g >= r >= b
            a = c000 + sg; b = c000 + sr + sg;
            w0 = 1 - dg; w1 = dg - dr; w2 = dr - db; w3 = db;
        }
    }
    for (int c = 0; c < 3; c++) out[c] = w0 * c000[c] + w1 * a[c] + w2 * b[c] + w3 * c111[c];
}

// -------------------------------------------------------------------- apply

// Byte offsets of R, G, B, A within a pixel, per layout.
struct Offsets { int r, g, b, a; };
static Offsets offsetsOf(Layout l) {
    switch (l) {
        case Layout::BGRA: return {2, 1, 0, 3};
        case Layout::ARGB: return {1, 2, 3, 0};
        default:           return {0, 1, 2, 3};
    }
}

template <typename Fn>
static void parallelRows(int height, Fn fn) {
    unsigned hw = std::thread::hardware_concurrency();
    int threads = int(std::min<unsigned>(hw ? hw : 4, 32));
    threads = std::max(1, std::min(threads, height / 16));
    if (threads == 1) {
        fn(0, height);
        return;
    }
    std::vector<std::thread> pool;
    pool.reserve(threads - 1);
    const int band = (height + threads - 1) / threads;
    for (int t = 1; t < threads; t++) {
        const int y0 = t * band, y1 = std::min(height, y0 + band);
        if (y0 < y1) pool.emplace_back([=] { fn(y0, y1); });
    }
    fn(0, std::min(height, band));
    for (auto& th : pool) th.join();
}

static inline uint8_t to8(float v) {
    v = v * 255.f + 0.5f;
    return uint8_t(v <= 0.f ? 0 : (v >= 255.f ? 255 : int(v)));
}

void apply8(const Lut3D& lut, const Image8& src, const Image8& dst, float amount) {
    const Offsets so = offsetsOf(src.layout), d_o = offsetsOf(dst.layout);
    const float inv = 1.f / 255.f;
    const int width = std::min(src.width, dst.width);
    parallelRows(std::min(src.height, dst.height), [&](int y0, int y1) {
        for (int y = y0; y < y1; y++) {
            const uint8_t* sp = src.data + y * src.rowBytes;
            uint8_t* dp = dst.data + y * dst.rowBytes;
            for (int x = 0; x < width; x++, sp += 4, dp += 4) {
                const float in[3] = {sp[so.r] * inv, sp[so.g] * inv, sp[so.b] * inv};
                const uint8_t a = sp[so.a];
                float o[3];
                sampleTetra(lut, in, o);
                for (int c = 0; c < 3; c++) o[c] = in[c] + (o[c] - in[c]) * amount;
                dp[d_o.r] = to8(o[0]);
                dp[d_o.g] = to8(o[1]);
                dp[d_o.b] = to8(o[2]);
                dp[d_o.a] = a;
            }
        }
    });
}

void applyF(const Lut3D& lut, const ImageF& src, const ImageF& dst, float amount) {
    const Offsets so = offsetsOf(src.layout), d_o = offsetsOf(dst.layout);
    const int width = std::min(src.width, dst.width);
    parallelRows(std::min(src.height, dst.height), [&](int y0, int y1) {
        for (int y = y0; y < y1; y++) {
            const float* sp = reinterpret_cast<const float*>(reinterpret_cast<const char*>(src.data) + y * src.rowBytes);
            float* dp = reinterpret_cast<float*>(reinterpret_cast<char*>(dst.data) + y * dst.rowBytes);
            for (int x = 0; x < width; x++, sp += 4, dp += 4) {
                const float in[3] = {sp[so.r], sp[so.g], sp[so.b]};
                const float a = sp[so.a];
                float o[3];
                sampleTetra(lut, in, o);
                for (int c = 0; c < 3; c++) o[c] = in[c] + (o[c] - in[c]) * amount;
                dp[d_o.r] = o[0];
                dp[d_o.g] = o[1];
                dp[d_o.b] = o[2];
                dp[d_o.a] = a;
            }
        }
    });
}

// --------------------------------------------------------------- names

static std::string percentDecode(const std::string& s) {
    if (s == "-") return std::string();
    std::string out;
    for (size_t i = 0; i < s.size(); i++) {
        if (s[i] == '%' && i + 2 < s.size()) {
            int v = 0;
            if (std::sscanf(s.substr(i + 1, 2).c_str(), "%2x", &v) == 1) {
                out.push_back(char(v));
                i += 2;
                continue;
            }
        }
        out.push_back(s[i]);
    }
    return out;
}

static std::string percentEncode(const std::string& s) {
    if (s.empty()) return "-";
    static const char* hex = "0123456789ABCDEF";
    std::string out;
    for (unsigned char c : s) {
        if (std::isalnum(c) || c == '-' || c == '_' || c == '.' || c == '~') {
            out.push_back(char(c));
        } else {
            out.push_back('%');
            out.push_back(hex[c >> 4]);
            out.push_back(hex[c & 15]);
        }
    }
    return out;
}

// ------------------------------------------------------ calibration pattern

void probeGrid(int n, int width, int height, int* cols, int* rows) {
    const int count = n * n * n;
    const double aspect = height > 0 ? double(width) / height : 1.0;
    *cols = std::max(1, int(std::ceil(std::sqrt(count * aspect))));
    *rows = (count + *cols - 1) / *cols;
}

ProbeArea probeArea(const Lut3D& lut, int width, int height) {
    ProbeArea a;
    auto edge = [](double f, int size) { return int(std::lround(std::min(1.0, std::max(0.0, f)) * size)); };
    a.x0 = edge(lut.probeRect[0], width);
    a.y0 = edge(lut.probeRect[1], height);
    a.x1 = std::max(a.x0 + 1, edge(lut.probeRect[2], width));
    a.y1 = std::max(a.y0 + 1, edge(lut.probeRect[3], height));
    if (lut.probeCols > 0 && lut.probeRows > 0) {
        a.cols = lut.probeCols;
        a.rows = lut.probeRows;
    } else {
        probeGrid(lut.probe, a.x1 - a.x0, a.y1 - a.y0, &a.cols, &a.rows);
    }
    return a;
}

void probeColour(int n, const ProbeArea& a, int x, int y, float out[3], const Lut3D* levels) {
    out[0] = out[1] = out[2] = 0.f;
    if (x < a.x0 || x >= a.x1 || y < a.y0 || y >= a.y1) return;
    const int col = int((long long)(x - a.x0) * a.cols / (a.x1 - a.x0));
    const int row = int((long long)(y - a.y0) * a.rows / (a.y1 - a.y0));
    const int idx = row * a.cols + col;
    if (idx >= n * n * n) return;
    const float k = 1.f / float(n - 1);
    out[0] = float(idx % n) * k;
    out[1] = float(idx / n % n) * k;
    out[2] = float(idx / (n * n)) * k;
    if (levels)
        for (int c = 0; c < 3; c++)
            out[c] = levels->domainMin[c] + (levels->domainMax[c] - levels->domainMin[c]) * shapeLevel(out[c], levels->shaper[c]);
}

void fillProbe8(int n, const ProbeArea& a, const Image8& dst, const Lut3D* levels) {
    const Offsets d_o = offsetsOf(dst.layout);
    parallelRows(dst.height, [&](int y0, int y1) {
        for (int y = y0; y < y1; y++) {
            uint8_t* dp = dst.data + y * dst.rowBytes;
            for (int x = 0; x < dst.width; x++, dp += 4) {
                float c[3];
                probeColour(n, a, x, y, c, levels);
                dp[d_o.r] = to8(c[0]);
                dp[d_o.g] = to8(c[1]);
                dp[d_o.b] = to8(c[2]);
                dp[d_o.a] = 255;
            }
        }
    });
}

void fillProbeF(int n, const ProbeArea& a, const ImageF& dst, const Lut3D* levels) {
    const Offsets d_o = offsetsOf(dst.layout);
    parallelRows(dst.height, [&](int y0, int y1) {
        for (int y = y0; y < y1; y++) {
            float* dp = reinterpret_cast<float*>(reinterpret_cast<char*>(dst.data) + y * dst.rowBytes);
            for (int x = 0; x < dst.width; x++, dp += 4) {
                float c[3];
                probeColour(n, a, x, y, c, levels);
                dp[d_o.r] = c[0];
                dp[d_o.g] = c[1];
                dp[d_o.b] = c[2];
                dp[d_o.a] = 1.f;
            }
        }
    });
}

// ------------------------------------------------------------ embedded LUTs

std::string embeddedText(const void* bytes, size_t len) {
    const uint8_t* b = static_cast<const uint8_t*>(bytes);
    if (!b || len < 6) return std::string();
    if (std::memcmp(b, "PMLUT", 5) == 0) return std::string(reinterpret_cast<const char*>(b), len);
    static const uint8_t kUtf16[] = {'P', 0, 'M', 0, 'L', 0, 'U', 0, 'T', 0};
    if (len < sizeof(kUtf16) || std::memcmp(b, kUtf16, sizeof(kUtf16)) != 0) return std::string();
    std::string ascii(len / 2, '\0');
    for (size_t i = 0; i < ascii.size(); i++) {
        if (b[2 * i + 1] != 0) return std::string();  // not ASCII: not ours
        ascii[i] = char(b[2 * i]);
    }
    return ascii;
}

std::vector<uint8_t> toUtf16(const std::string& ascii) {
    std::vector<uint8_t> out(ascii.size() * 2, 0);
    for (size_t i = 0; i < ascii.size(); i++) out[2 * i] = uint8_t(ascii[i]);
    return out;
}

// " S <lo r g b> <hi r g b> <shaper r g b>" in millionths at `p` (build 21+):
// sets the domain and shaper. Returns the characters read (0 if there is no
// S block), or -1 if it's malformed.
static int readShaped(const char* p, Lut3D& out) {
    // "S" then a space: base64 has no spaces, so LUT data starting with S isn't one.
    int lead = 0;
    while (p[lead] == ' ') lead++;
    if (p[lead] != 'S' || p[lead + 1] != ' ') return 0;
    long v[9] = {};
    int used = 0;
    if (std::sscanf(p + lead, "S %ld %ld %ld %ld %ld %ld %ld %ld %ld%n", &v[0], &v[1], &v[2], &v[3], &v[4], &v[5], &v[6], &v[7], &v[8], &used) != 9)
        return -1;
    used += lead;
    for (int c = 0; c < 3; c++) {
        const float lo = v[c] / 1e6f, hi = v[3 + c] / 1e6f, sh = v[6 + c] / 1e6f;
        if (!(hi > lo) || lo < -1.f || hi > 4.f || !(sh >= 0.1f && sh <= 10.f)) return -1;
        out.domainMin[c] = lo;
        out.domainMax[c] = hi;
        out.shaper[c] = sh;
    }
    return used;
}

static bool hasShape(const Lut3D& lut) {
    for (int c = 0; c < 3; c++)
        if (lut.domainMin[c] != 0.f || lut.domainMax[c] != 1.f || lut.shaper[c] != 1.f) return true;
    return false;
}

static std::string shapedText(const Lut3D& lut) {
    if (!hasShape(lut)) return std::string();
    auto m = [](float f) { return std::to_string(std::lround(double(f) * 1e6)); };
    std::string s = " S";
    for (int c = 0; c < 3; c++) s += " " + m(lut.domainMin[c]);
    for (int c = 0; c < 3; c++) s += " " + m(lut.domainMax[c]);
    for (int c = 0; c < 3; c++) s += " " + m(lut.shaper[c]);
    return s;
}

bool parseEmbeddedText(const std::string& text, Lut3D& out, std::string* error) {
    auto fail = [&](const char* msg) {
        if (error) *error = msg;
        return false;
    };
    out = Lut3D();
    if (text.compare(0, 6, "PMLUT0") == 0) return true;
    if (text.compare(0, 6, "PMLUTP") == 0) {
        int n = 0, cols = 0, rows = 0, end = 0;
        long r[4] = {};
        const std::string line = text.substr(0, 400);
        const int got = std::sscanf(line.c_str(), "PMLUTP %d %d %d %ld %ld %ld %ld%n", &n, &cols, &rows, &r[0], &r[1], &r[2], &r[3], &end);
        if (got < 1 || n < 2 || n > 64) return fail("bad calibration pattern size");
        out.probe = n;
        if (got == 1 || got == 2) {
            // Over the whole frame, maybe with levels: "PMLUTP <n> S ...".
            int endN = 0;
            std::sscanf(line.c_str(), "PMLUTP %d%n", &n, &endN);
            const int shaped = endN > 0 ? readShaped(line.c_str() + endN, out) : 0;
            if (shaped < 0) return fail("bad calibration pattern levels");
            return true;
        }
        // Integers, so no locale can misread a decimal point.
        const bool rectOk = got == 7 && r[0] >= 0 && r[1] >= 0 && r[0] < r[2] && r[1] < r[3] && r[2] <= 1000000 && r[3] <= 1000000;
        if (!rectOk || cols < 1 || rows < 1 || (long long)cols * rows < (long long)n * n * n || (long long)cols * rows > 4000000)
            return fail("bad calibration pattern area");
        out.probeCols = cols;
        out.probeRows = rows;
        for (int i = 0; i < 4; i++) out.probeRect[i] = r[i] / 1e6;
        if (end > 0 && readShaped(line.c_str() + end, out) < 0) return fail("bad calibration pattern levels");
        return true;
    }
    // "PMLUT3 <id> <name> <size> <lo> <hi>", "PMLUT2 <id> <size> <lo> <hi>" or
    // "PMLUT1 <size> <lo> <hi>", then the data. The fields are read one by one
    // from the text itself, however long the name. Builds before 22 ran sscanf
    // over its first 96 characters: when that cut fell inside <hi>, the
    // shortened number was taken and the rest of its digits decoded as data,
    // a scrambled LUT (names of 57 to 65 encoded characters, give or take the
    // ID's length).
    const char kind = text.size() > 6 && text.compare(0, 5, "PMLUT") == 0 ? text[5] : 0;
    if (kind != '1' && kind != '2' && kind != '3')
        return fail("not a ProMatch LUT (expected PMLUT3 <id> <name> <size> <lo> <hi> <data>)");
    const char* p = text.c_str() + 6;
    const char* const end = text.c_str() + text.size();
    // Each field follows at least one blank.
    auto gap = [&] {
        const char* was = p;
        skipBlank(p, end);
        return p > was;
    };
    long id = 0, side = 0;
    float lo = 0, hi = 0;
    std::string name;
    bool ok = kind == '1' || (gap() && readInt(p, end, id));
    if (ok && kind == '3') ok = gap() && readWord(p, end, name, 4096);
    ok = ok && gap() && readInt(p, end, side) && gap() && readFloat(p, end, lo) && gap() && readFloat(p, end, hi);
    if (!ok) {
        return fail(kind == '3' ? "not a ProMatch LUT (expected PMLUT3 <id> <name> <size> <lo> <hi> <data>)"
                                : "not a ProMatch LUT (expected PMLUT2 <id> <size> <lo> <hi> <data>)");
    }
    skipBlank(p, end);
    size_t consumed = size_t(p - text.c_str());
    if (kind == '3') {
        out.name = percentDecode(name);
        const int shaped = readShaped(text.c_str() + consumed, out);
        if (shaped < 0) return fail("bad LUT domain");
        consumed += size_t(shaped);
    }
    out.id = id;
    if (side < 2 || side > 129) return fail("LUT size out of range");
    const int size = int(side);
    const size_t values = size_t(size) * size * size * 3;
    int dec[256];
    for (int i = 0; i < 256; i++) dec[i] = -1;
    static const char kB64[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    for (int i = 0; i < 64; i++) dec[(uint8_t)kB64[i]] = i;
    out.size = size;
    out.data.resize(values);
    const float scale = (hi - lo) / 65535.f;
    size_t v = 0;
    uint32_t acc = 0, word = 0;
    int bits = 0, half = 0;
    for (size_t i = consumed; i < text.size() && v < values; i++) {
        const int d = dec[(uint8_t)text[i]];
        if (d < 0) {
            if (text[i] == '=') break;
            continue;  // whitespace
        }
        acc = (acc << 6) | uint32_t(d);
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            const uint32_t byte = (acc >> bits) & 0xFF;
            if (half == 0) {
                word = byte;
                half = 1;
            } else {
                out.data[v++] = lo + float(word | (byte << 8)) * scale;
                half = 0;
            }
        }
    }
    if (v != values) return fail("LUT data is truncated");
    return true;
}

std::string toEmbeddedText(const Lut3D& lut, long id, const std::string& name) {
    float lo = 0, hi = 1;
    if (!lut.data.empty()) {
        lo = *std::min_element(lut.data.begin(), lut.data.end());
        hi = *std::max_element(lut.data.begin(), lut.data.end());
    }
    if (!(hi > lo)) hi = lo + 1;
    std::vector<uint8_t> bytes(lut.data.size() * 2);
    const double scale = 65535.0 / (double(hi) - double(lo));
    for (size_t i = 0; i < lut.data.size(); i++) {
        const long q = std::lround((double(lut.data[i]) - lo) * scale);
        const uint16_t v = uint16_t(q < 0 ? 0 : (q > 65535 ? 65535 : q));
        bytes[2 * i] = uint8_t(v & 255);
        bytes[2 * i + 1] = uint8_t(v >> 8);
    }
    static const char kB64[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    std::string b64;
    b64.reserve((bytes.size() + 2) / 3 * 4);
    for (size_t i = 0; i < bytes.size(); i += 3) {
        const uint32_t n = (uint32_t(bytes[i]) << 16) | (i + 1 < bytes.size() ? uint32_t(bytes[i + 1]) << 8 : 0) |
                           (i + 2 < bytes.size() ? uint32_t(bytes[i + 2]) : 0);
        b64.push_back(kB64[(n >> 18) & 63]);
        b64.push_back(kB64[(n >> 12) & 63]);
        b64.push_back(i + 1 < bytes.size() ? kB64[(n >> 6) & 63] : '=');
        b64.push_back(i + 2 < bytes.size() ? kB64[n & 63] : '=');
    }
    char head[96];
    std::snprintf(head, sizeof(head), " %d %.9g %.9g", lut.size, double(lo), double(hi));
    // A decimal-comma locale writes "0,5": the text always has points.
    for (char* c = head; *c; c++)
        if (*c == ',') *c = '.';
    return "PMLUT3 " + std::to_string(id) + " " + percentEncode(name) + head + shapedText(lut) + " " + b64;
}

// Fast content hash for the cache (64-bit words, multiply-xorshift).
static uint64_t contentHash(const uint8_t* p, size_t n) {
    uint64_t h = 0x9E3779B97F4A7C15ull ^ n;
    size_t i = 0;
    for (; i + 8 <= n; i += 8) {
        uint64_t w;
        std::memcpy(&w, p + i, 8);
        h = (h ^ w) * 0xFF51AFD7ED558CCDull;
        h ^= h >> 32;
    }
    for (; i < n; i++) h = (h ^ p[i]) * 0x100000001B3ull;
    return h;
}

std::shared_ptr<const Lut3D> embeddedLut(const void* bytes, size_t len, std::string* error) {
    if (!bytes || len < 6) return nullptr;
    const uint64_t key = contentHash(static_cast<const uint8_t*>(bytes), len);
    static std::mutex mu;
    static std::vector<std::pair<uint64_t, std::shared_ptr<const Lut3D>>> recent;  // newest last
    {
        std::lock_guard<std::mutex> lock(mu);
        for (auto& e : recent)
            if (e.first == key) return e.second;  // may be nullptr: "none" or bad, decided once
    }
    const std::string text = embeddedText(bytes, len);
    std::shared_ptr<Lut3D> lut;
    if (text.empty()) {
        if (error) *error = "parameter does not hold PMLUT text";
    } else {
        lut = std::make_shared<Lut3D>();
        if (!parseEmbeddedText(text, *lut, error) || (lut->size == 0 && lut->probe == 0)) lut.reset();
    }
    std::lock_guard<std::mutex> lock(mu);
    recent.emplace_back(key, lut);
    if (recent.size() > 8) recent.erase(recent.begin());
    return lut;
}

// --------------------------------------------------------------------- files

#ifdef _WIN32
static const wchar_t kSep = L'\\';
#else
static const wchar_t kSep = L'/';
#endif

std::string toUtf8(const std::wstring& w) {
    std::string s;
#ifdef _WIN32
    if (w.empty()) return s;
    const int n = WideCharToMultiByte(CP_UTF8, 0, w.data(), int(w.size()), nullptr, 0, nullptr, nullptr);
    s.assign(size_t(n), ' ');
    WideCharToMultiByte(CP_UTF8, 0, w.data(), int(w.size()), &s[0], n, nullptr, nullptr);
#else
    for (wchar_t wc : w) {
        const uint32_t c = uint32_t(wc);
        if (c < 0x80) {
            s.push_back(char(c));
        } else if (c < 0x800) {
            s.push_back(char(0xC0 | (c >> 6)));
            s.push_back(char(0x80 | (c & 0x3F)));
        } else if (c < 0x10000) {
            s.push_back(char(0xE0 | (c >> 12)));
            s.push_back(char(0x80 | ((c >> 6) & 0x3F)));
            s.push_back(char(0x80 | (c & 0x3F)));
        } else {
            s.push_back(char(0xF0 | (c >> 18)));
            s.push_back(char(0x80 | ((c >> 12) & 0x3F)));
            s.push_back(char(0x80 | ((c >> 6) & 0x3F)));
            s.push_back(char(0x80 | (c & 0x3F)));
        }
    }
#endif
    return s;
}

std::wstring fromUtf8(const std::string& s) {
    std::wstring w;
#ifdef _WIN32
    if (s.empty()) return w;
    const int n = MultiByteToWideChar(CP_UTF8, 0, s.data(), int(s.size()), nullptr, 0);
    w.assign(size_t(n), L'\0');
    MultiByteToWideChar(CP_UTF8, 0, s.data(), int(s.size()), &w[0], n);
#else
    for (size_t i = 0; i < s.size();) {
        const unsigned char b = (unsigned char)s[i];
        int extra = b >= 0xF0 ? 3 : b >= 0xE0 ? 2 : b >= 0xC0 ? 1 : 0;
        uint32_t c = extra == 3 ? (b & 0x07) : extra == 2 ? (b & 0x0F) : extra == 1 ? (b & 0x1F) : b;
        if (i + size_t(extra) >= s.size()) break;  // truncated sequence
        for (int k = 1; k <= extra; k++) c = (c << 6) | ((unsigned char)s[i + k] & 0x3F);
        w.push_back(wchar_t(c));
        i += size_t(extra) + 1;
    }
#endif
    return w;
}

FILE* openFile(const std::wstring& path, const char* mode) {
#ifdef _WIN32
    const std::wstring wmode(mode, mode + std::strlen(mode));
    return _wfopen(path.c_str(), wmode.c_str());
#else
    return std::fopen(toUtf8(path).c_str(), mode);
#endif
}

bool fileExists(const std::wstring& path) {
#ifdef _WIN32
    return GetFileAttributesW(path.c_str()) != INVALID_FILE_ATTRIBUTES;
#else
    struct stat st;
    return stat(toUtf8(path).c_str(), &st) == 0;
#endif
}

// Size and modification time of a file, or false if it can't be read.
static bool fileStamp(const std::wstring& path, uint64_t& size, uint64_t& time) {
#ifdef _WIN32
    WIN32_FILE_ATTRIBUTE_DATA a;
    if (!GetFileAttributesExW(path.c_str(), GetFileExInfoStandard, &a)) return false;
    size = (uint64_t(a.nFileSizeHigh) << 32) | a.nFileSizeLow;
    time = (uint64_t(a.ftLastWriteTime.dwHighDateTime) << 32) | a.ftLastWriteTime.dwLowDateTime;
#else
    struct stat st;
    if (stat(toUtf8(path).c_str(), &st) != 0) return false;
    size = uint64_t(st.st_size);
    time = uint64_t(st.st_mtime);
#endif
    return true;
}

std::string linkedText(long link) {
    if (link <= 0) return std::string();
#ifdef _WIN32
    const std::wstring rel = L"links\\" + std::to_wstring(link) + L".pmlut";
#else
    const std::wstring rel = L"links/" + std::to_wstring(link) + L".pmlut";
#endif
    const std::wstring path = dataPath(rel);
    uint64_t size = 0, time = 0;
    if (!fileStamp(path, size, time)) return std::string();
    struct Entry {
        long link;
        uint64_t size, time;
        std::string text;
    };
    static std::mutex mu;
    static std::vector<Entry> recent;  // newest last
    {
        std::lock_guard<std::mutex> lock(mu);
        for (const Entry& e : recent)
            if (e.link == link && e.size == size && e.time == time) return e.text;
    }
    std::string text;
    if (FILE* f = openFile(path, "rb")) {
        char buf[1 << 16];
        size_t n;
        while ((n = std::fread(buf, 1, sizeof(buf), f)) > 0) text.append(buf, n);
        std::fclose(f);
    }
    while (!text.empty() && (text.back() == '\n' || text.back() == '\r' || text.back() == ' ')) text.pop_back();
    // Half-written (the panel writes a temp file and renames, but be safe): try again next time.
    if (text.size() != size && text.size() + 2 < size) return std::string();
    std::lock_guard<std::mutex> lock(mu);
    recent.push_back(Entry{link, size, time, text});
    if (recent.size() > 8) recent.erase(recent.begin());
    return text;
}

bool writeDataText(const std::wstring& folder, const std::wstring& name, const std::string& text) {
    const std::wstring dir = dataPath(folder);
#ifdef _WIN32
    CreateDirectoryW(dataPath(L"").substr(0, dataPath(L"").size() - 1).c_str(), nullptr);
    CreateDirectoryW(dir.c_str(), nullptr);
    const std::wstring path = dir + L"\\" + name;
#else
    mkdir(toUtf8(dataPath(L"")).c_str(), 0755);
    mkdir(toUtf8(dir).c_str(), 0755);
    const std::wstring path = dir + L"/" + name;
#endif
    // Written beside it, then renamed: a reader never sees half a file.
    const std::wstring tmp = path + L".tmp";
    FILE* f = openFile(tmp, "wb");
    if (!f) return false;
    const bool ok = std::fwrite(text.data(), 1, text.size(), f) == text.size();
    std::fclose(f);
    if (!ok) return false;
#ifdef _WIN32
    return MoveFileExW(tmp.c_str(), path.c_str(), MOVEFILE_REPLACE_EXISTING) != 0;
#else
    return std::rename(toUtf8(tmp).c_str(), toUtf8(path).c_str()) == 0;
#endif
}

bool writeLinkedText(long link, const std::string& text) {
    if (link <= 0 || text.empty()) return false;
    return writeDataText(L"links", std::to_wstring(link) + L".pmlut", text);
}

std::shared_ptr<const Lut3D> linkedLut(long link, std::string* error) {
    const std::string text = linkedText(link);
    if (text.empty()) {
        if (error && link > 0) *error = "no file for link " + std::to_string(link);
        return nullptr;
    }
    return embeddedLut(text.data(), text.size(), error);
}

#ifndef _WIN32
static std::wstring homeDir() {
    const char* home = std::getenv("HOME");
    return fromUtf8(home ? home : "");
}
#endif

std::wstring dataPath(const std::wstring& rel) {
    std::wstring base;
#ifdef _WIN32
    PWSTR roaming = nullptr;
    if (SUCCEEDED(SHGetKnownFolderPath(FOLDERID_RoamingAppData, 0, nullptr, &roaming))) base = roaming;
    CoTaskMemFree(roaming);
#else
    base = homeDir() + L"/Library/Application Support";
#endif
    return base + kSep + L"ProMatch" + kSep + rel;
}

// Create the data folder (its parent always exists on both platforms).
static void makeDataDir() {
    std::wstring dir = dataPath(L"");
    if (!dir.empty()) dir.pop_back();  // the trailing separator
#ifdef _WIN32
    CreateDirectoryW(dir.c_str(), nullptr);
#else
    mkdir(toUtf8(dir).c_str(), 0755);
#endif
}

std::wstring lutFolder() {
    FILE* f = openFile(dataPath(L"lut-folder.txt"), "rb");
    if (f) {
        char buf[2048] = {};
        const size_t n = std::fread(buf, 1, sizeof(buf) - 1, f);
        std::fclose(f);
        std::string utf8(buf, n);
        while (!utf8.empty() && (utf8.back() == '\n' || utf8.back() == '\r' || utf8.back() == ' ')) utf8.pop_back();
        if (!utf8.empty()) {
            const std::wstring w = fromUtf8(utf8);
            if (fileExists(w)) return w;
        }
    }
#ifdef _WIN32
    PWSTR docs = nullptr;
    std::wstring out;
    if (SUCCEEDED(SHGetKnownFolderPath(FOLDERID_Documents, 0, nullptr, &docs))) out = std::wstring(docs) + L"\\ProMatch LUTs";
    CoTaskMemFree(docs);
    return out;
#else
    const std::wstring home = homeDir();
    return home.empty() ? std::wstring() : home + L"/Documents/ProMatch LUTs";
#endif
}

static std::mutex gLogMu;
static std::string gLogHeader;

void setLogHeader(const std::string& line) {
    std::lock_guard<std::mutex> lock(gLogMu);
    gLogHeader = line;
}

// Past this size the log starts again, the old one kept as effect.old.log.
static const uint64_t kLogMax = 1 << 20;

void logLine(const char* fmt, ...) {
    char msg[1024];
    va_list ap;
    va_start(ap, fmt);
    std::vsnprintf(msg, sizeof(msg), fmt, ap);
    va_end(ap);
    std::lock_guard<std::mutex> lock(gLogMu);
    // Under the lock: localtime's result is shared between threads on macOS.
    std::time_t now = std::time(nullptr);
    char stamp[32];
    std::strftime(stamp, sizeof(stamp), "%Y-%m-%d %H:%M:%S", std::localtime(&now));
    const std::wstring path = dataPath(L"effect.log");
    uint64_t size = 0, time = 0;
    bool restarted = false;
    if (fileStamp(path, size, time) && size > kLogMax) {
        const std::wstring old = dataPath(L"effect.old.log");
#ifdef _WIN32
        restarted = MoveFileExW(path.c_str(), old.c_str(), MOVEFILE_REPLACE_EXISTING) != 0;
#else
        restarted = std::rename(toUtf8(path).c_str(), toUtf8(old).c_str()) == 0;
#endif
    }
    FILE* f = openFile(path, "a");
    if (!f) {
        // The panel creates the folder; the effect may load before it ever ran.
        makeDataDir();
        f = openFile(path, "a");
    }
    if (!f) return;
    // The panel finds the running build in this file: say it again in a new one.
    if (restarted && !gLogHeader.empty()) std::fprintf(f, "%s  %s (log restarted)\n", stamp, gLogHeader.c_str());
    std::fprintf(f, "%s  %s\n", stamp, msg);
    std::fclose(f);
}

bool firstSight(const std::string& key) {
    static std::mutex mu;
    static std::vector<std::string> recent;  // newest last
    std::lock_guard<std::mutex> lock(mu);
    for (const std::string& k : recent)
        if (k == key) return false;
    recent.push_back(key);
    if (recent.size() > 32) recent.erase(recent.begin());
    return true;
}

}  // namespace pm
