// Standalone check of the LUT engine, no Adobe SDK needed.
//   lutapply <lut.cube> <in.rgba> <out.rgba> <width> <height> [amount=1] [f32]
// in/out are raw 8-bit RGBA. With "f32" the frame goes through the float
// path (as Premiere's BGRA_4444_32f would) and is quantised back to 8-bit.
// Driven by scripts/native-check.ts, which compares against src/core/lut.ts.
#include <algorithm>
#include <chrono>
#include <clocale>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fstream>
#include <sstream>
#include <vector>

#include "../src/lut_engine.h"

static std::string slurp(const char* path) {
    std::ifstream f(path, std::ios::binary);
    std::stringstream ss;
    ss << f.rdbuf();
    return ss.str();
}

// lutapply --embedded <lut.cube> <embedded.txt>: decode the panel's embedded
// text the way the effect gets it from Premiere (UTF-16LE bytes), and compare
// it with the .cube.
static int checkEmbedded(const char* cubePath, const char* textPath) {
    pm::Lut3D cube;
    std::string err;
    if (!pm::parseCube(slurp(cubePath), cube, &err)) {
        std::fprintf(stderr, "parse: %s\n", err.c_str());
        return 1;
    }
    const std::vector<uint8_t> param = pm::toUtf16(slurp(textPath));
    auto lut = pm::embeddedLut(param.data(), param.size(), &err);
    if (!lut || lut->size != cube.size) {
        std::fprintf(stderr, "decode failed: %s\n", err.c_str());
        return 1;
    }
    double maxDiff = 0;
    for (size_t i = 0; i < cube.data.size(); i++) maxDiff = std::max(maxDiff, double(std::fabs(cube.data[i] - lut->data[i])));
    // What the LUT button stores: the effect's own encoding of the .cube, decoded back.
    pm::Lut3D again;
    const std::string mine = pm::toEmbeddedText(cube, 0, lut->name);
    double reDiff = 1;
    if (pm::parseEmbeddedText(mine, again) && again.size == cube.size && again.name == lut->name) {
        reDiff = 0;
        for (size_t i = 0; i < cube.data.size(); i++) reDiff = std::max(reDiff, double(std::fabs(cube.data[i] - again.data[i])));
    }
    // "PMLUT0" is no LUT, "PMLUTP <n>" the calibration pattern, and foreign bytes are rejected.
    const std::vector<uint8_t> none = pm::toUtf16("PMLUT0");
    const bool noneOk = !pm::embeddedLut(none.data(), none.size());
    const std::vector<uint8_t> pat = pm::toUtf16("PMLUTP 17");
    auto probe = pm::embeddedLut(pat.data(), pat.size());
    bool patternOk = probe && probe->probe == 17 && probe->size == 0 && probe->probeCols == 0;
    // Over part of the frame, with its own grid: the area in pixels, and bad areas refused.
    pm::Lut3D part;
    if (pm::parseEmbeddedText("PMLUTP 17 53 93 250000 0 750000 1000000", part)) {
        const pm::ProbeArea a = pm::probeArea(part, 3840, 2160);
        float c[3];
        pm::probeColour(17, a, 959, 100, c);
        const bool black = c[0] == 0 && c[1] == 0 && c[2] == 0;
        pm::probeColour(17, a, 960 + 1920 / 53 + 2, 3, c);  // second cell: r = 1/16
        patternOk = patternOk && a.cols == 53 && a.rows == 93 && a.x0 == 960 && a.x1 == 2880 && a.y0 == 0 && a.y1 == 2160 &&
                    black && std::fabs(c[0] - 1.f / 16) < 1e-6f && c[1] == 0 && c[2] == 0;
    } else {
        patternOk = false;
    }
    pm::Lut3D bad;
    patternOk = patternOk && !pm::parseEmbeddedText("PMLUTP 17 10 10 0 0 1000000 1000000", bad) &&
                !pm::parseEmbeddedText("PMLUTP 17 53 93 500000 0 400000 1000000", bad);
    const char junk[] = "<Lumetri>not ours</Lumetri>";
    const bool junkOk = !pm::embeddedLut(junk, sizeof(junk) - 1);
    // Under a decimal-comma locale (a host may set one) the texts must read
    // and write as they do without: "none" when this computer has no such locale.
    const char* commaLocale = "none";
    {
        const char* was = std::setlocale(LC_NUMERIC, nullptr);
        const std::string keep = was ? was : "C";
        bool set = false;
        for (const char* name : {"de-DE", "de_DE.UTF-8", "de_DE", "fr_FR.UTF-8"}) {
            if (std::setlocale(LC_NUMERIC, name)) {
                set = true;
                break;
            }
        }
        if (set) {
            pm::Lut3D text2, cube2;
            const bool same = pm::parseEmbeddedText(slurp(textPath), text2) && text2.data == lut->data &&
                              pm::parseCube(slurp(cubePath), cube2) && cube2.data == cube.data &&
                              pm::toEmbeddedText(cube, 0, lut->name) == mine;
            commaLocale = same ? "ok" : "FAILED";
            std::setlocale(LC_NUMERIC, keep.c_str());
        }
    }
    std::printf("{\"size\":%d,\"id\":%ld,\"name\":\"%s\",\"paramBytes\":%zu,\"maxDiff255\":%.5f,\"reencodedDiff255\":%.5f,"
                "\"emptyIsNone\":%s,\"pattern\":%s,\"foreignRejected\":%s,\"commaLocale\":\"%s\"}\n",
                lut->size, lut->id, lut->name.c_str(), param.size(), maxDiff * 255, reDiff * 255, noneOk ? "true" : "false",
                patternOk ? "true" : "false", junkOk ? "true" : "false", commaLocale);
    return noneOk && patternOk && junkOk && maxDiff * 255 < 0.01 && reDiff * 255 < 0.01 && std::strcmp(commaLocale, "FAILED") != 0 ? 0 : 1;
}

// lutapply --shaper [panel-text]: the shaped domain (build 21): pattern
// levels, the lookup on a shaped grid, the text both ways, and what must be
// refused. With panel-text (a file holding the panel's PMLUT3 text with an S
// block, src/core/lut.ts toEmbeddedText), that it decodes to the same domain.
static int checkShaper(const char* panelPath) {
    int fails = 0;
    auto expect = [&](bool ok, const char* what) {
        if (!ok) {
            std::fprintf(stderr, "FAIL shaper: %s\n", what);
            fails++;
        }
    };
    // Pattern levels: lo + (hi - lo) * (i / (n - 1))^(1 / shaper), per channel.
    pm::Lut3D pat;
    expect(pm::parseEmbeddedText("PMLUTP 17 53 93 0 0 1000000 1000000 S 0 100000 0 562500 600000 1000000 2000000 1000000 500000", pat),
           "placed pattern with levels parses");
    const pm::ProbeArea a = pm::probeArea(pat, 5300, 9300);  // 100 x 100 px cells
    float c[3];
    pm::probeColour(17, a, 50 + 100 * 8, 50, c, &pat);  // cell 8: r level 8, g 0, b 0
    expect(std::fabs(c[0] - 0.5625f * std::sqrt(0.5f)) < 1e-6f, "red level follows the shaper (sqrt)");
    expect(std::fabs(c[1] - 0.1f) < 1e-6f && std::fabs(c[2] - 0.f) < 1e-6f, "levels start at each channel's lo");
    pm::probeColour(17, a, 50 + 100 * 16, 50 + 100 * 4, c, &pat);  // idx 16 + 4*53 = 228: r 7, g 13, b 0
    expect(std::fabs(c[1] - (0.1f + 0.5f * 13.f / 16.f)) < 1e-6f, "shaper 1 keeps green's levels even");
    pm::Lut3D whole;
    expect(pm::parseEmbeddedText("PMLUTP 17 S 0 0 0 500000 500000 500000 1000000 1000000 1000000", whole) && whole.probe == 17 &&
               whole.domainMax[0] == 0.5f && whole.probeCols == 0,
           "whole-frame pattern with levels parses");
    pm::Lut3D plain;
    expect(pm::parseEmbeddedText("PMLUTP 17 53 93 0 0 1000000 1000000", plain) && plain.shaper[0] == 1.f && plain.domainMax[2] == 1.f,
           "a pattern without levels keeps 0..1");
    pm::Lut3D bad;
    expect(!pm::parseEmbeddedText("PMLUTP 17 53 93 0 0 1000000 1000000 S 0 0 0 0 1000000 1000000 1000000 1000000 1000000", bad), "lo = hi refused");
    expect(!pm::parseEmbeddedText("PMLUTP 17 53 93 0 0 1000000 1000000 S 0 0 0 1000000 1000000 1000000 0 1000000 1000000", bad), "shaper 0 refused");
    expect(!pm::parseEmbeddedText("PMLUTP 17 53 93 0 0 1000000 1000000 S 1 2 3", bad), "short S block refused");

    // A LUT baked on the shaped grid reproduces its function at the grid points.
    pm::Lut3D lut;
    lut.size = 9;
    const float lo = 0.05f, hi = 0.6f, sh = 2.5f;
    for (int c2 = 0; c2 < 3; c2++) {
        lut.domainMin[c2] = lo;
        lut.domainMax[c2] = hi;
        lut.shaper[c2] = sh;
    }
    auto xAt = [&](int i) { return lo + (hi - lo) * pm::shapeLevel(float(i) / 8.f, sh); };
    auto f = [](float x, int ch) { return x * x + 0.1f * ch; };
    lut.data.resize(9 * 9 * 9 * 3);
    for (int b = 0; b < 9; b++)
        for (int g = 0; g < 9; g++)
            for (int r = 0; r < 9; r++) {
                float* d = &lut.data[((b * 9 + g) * 9 + r) * 3];
                d[0] = f(xAt(r), 0);
                d[1] = f(xAt(g), 1);
                d[2] = f(xAt(b), 2);
            }
    double worst = 0;
    for (int i = 0; i < 9; i++) {
        const float in[3] = {xAt(i), xAt(8 - i), xAt(i / 2)};
        float out[3];
        pm::sampleTetra(lut, in, out);
        for (int ch = 0; ch < 3; ch++) worst = std::max(worst, double(std::fabs(out[ch] - f(in[ch], ch))));
    }
    expect(worst < 1e-5, "shaped lookup is exact at the grid points");
    float in[3] = {0.9f, 0.0f, 0.3f}, out[3];
    pm::sampleTetra(lut, in, out);
    expect(std::fabs(out[0] - f(hi, 0)) < 1e-5f && std::fabs(out[1] - f(lo, 1)) < 1e-5f, "outside the domain clamps to its edges");

    // The text both ways, and a LUT whose data starts with "S" isn't taken for an S block.
    const std::string text = pm::toEmbeddedText(lut, 42, "shaped");
    pm::Lut3D back;
    expect(text.find(" S 50000 50000 50000 600000 600000 600000 2500000 2500000 2500000 ") != std::string::npos, "S block written");
    expect(pm::parseEmbeddedText(text, back) && back.id == 42 && back.shaper[1] == 2.5f && std::fabs(back.domainMin[2] - lo) < 1e-6f &&
               back.size == 9,
           "S block read back");
    double re = 0;
    for (size_t i = 0; i < lut.data.size(); i++) re = std::max(re, double(std::fabs(lut.data[i] - back.data[i])));
    expect(re < 1e-4, "data unchanged by the S block");
    pm::Lut3D unshaped = lut;
    for (int c2 = 0; c2 < 3; c2++) unshaped.domainMin[c2] = 0, unshaped.domainMax[c2] = 1, unshaped.shaper[c2] = 1;
    const std::string old = pm::toEmbeddedText(unshaped, 7, "-");
    expect(old.find(" S ") == std::string::npos, "no S block without a shape");
    pm::Lut3D sData;
    // "SVRY" decodes as data: a LUT whose first bytes encode to 'S' must still parse (size 2 = 24 values = 48 bytes = 64 chars).
    expect(pm::parseEmbeddedText("PMLUT3 1 - 2 0 1 SVRYAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", sData) && sData.size == 2 && sData.shaper[0] == 1.f,
           "data starting with S is data");
    expect(!pm::parseEmbeddedText("PMLUT3 1 - 2 0 1 S 0 0 0 1000000 1000000 1000000 99000000 1000000 1000000 AAAA", bad), "shaper 99 refused");

    if (panelPath) {
        pm::Lut3D panel;
        std::string err;
        const bool ok = pm::parseEmbeddedText(slurp(panelPath), panel, &err);
        expect(ok, ("panel's shaped text parses: " + err).c_str());
        if (ok) std::printf("{\"panelSize\":%d,\"domain\":[%.6f,%.6f],\"shaper\":%.6f}\n", panel.size, panel.domainMin[0], panel.domainMax[0], panel.shaper[0]);
    }
    std::printf("{\"shaperChecks\":%s}\n", fails ? "false" : "true");
    return fails ? 1 : 0;
}

int main(int argc, char** argv) {
    if (argc == 4 && std::strcmp(argv[1], "--embedded") == 0) return checkEmbedded(argv[2], argv[3]);
    if (argc >= 2 && std::strcmp(argv[1], "--shaper") == 0) return checkShaper(argc > 2 ? argv[2] : nullptr);
    if (argc < 6) {
        std::fprintf(stderr, "usage: lutapply <lut.cube> <in.rgba> <out.rgba> <width> <height> [amount] [f32]\n");
        return 2;
    }
    const int w = std::atoi(argv[4]), h = std::atoi(argv[5]);
    const float amount = argc > 6 ? float(std::atof(argv[6])) : 1.f;
    const bool f32 = argc > 7 && std::strcmp(argv[7], "f32") == 0;

    std::ifstream cf(argv[1], std::ios::binary);
    std::stringstream ss;
    ss << cf.rdbuf();
    pm::Lut3D lut;
    std::string err;
    auto t0 = std::chrono::steady_clock::now();
    if (!pm::parseCube(ss.str(), lut, &err)) {
        std::fprintf(stderr, "parse: %s\n", err.c_str());
        return 1;
    }
    auto t1 = std::chrono::steady_clock::now();

    std::vector<uint8_t> px(size_t(w) * h * 4);
    std::ifstream in(argv[2], std::ios::binary);
    in.read(reinterpret_cast<char*>(px.data()), px.size());
    if (size_t(in.gcount()) != px.size()) {
        std::fprintf(stderr, "input is not %dx%d RGBA\n", w, h);
        return 1;
    }

    double ms;
    if (f32) {
        std::vector<float> f(px.size());
        for (size_t i = 0; i < px.size(); i++) f[i] = px[i] / 255.f;
        pm::ImageF img{f.data(), w, h, long(w) * 16, pm::Layout::RGBA};
        auto a = std::chrono::steady_clock::now();
        pm::applyF(lut, img, img, amount);
        ms = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - a).count();
        for (size_t i = 0; i < px.size(); i++) {
            float v = f[i] * 255.f + 0.5f;
            px[i] = uint8_t(v <= 0 ? 0 : v >= 255 ? 255 : int(v));
        }
    } else {
        pm::Image8 img{px.data(), w, h, long(w) * 4, pm::Layout::RGBA};
        auto a = std::chrono::steady_clock::now();
        pm::apply8(lut, img, img, amount);
        ms = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - a).count();
    }
    std::ofstream out(argv[3], std::ios::binary);
    out.write(reinterpret_cast<const char*>(px.data()), px.size());
    std::printf("{\"size\":%d,\"parseMs\":%.1f,\"applyMs\":%.2f}\n", lut.size,
                std::chrono::duration<double, std::milli>(t1 - t0).count(), ms);
    return 0;
}
