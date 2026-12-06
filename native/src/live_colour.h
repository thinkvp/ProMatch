// What Premiere tells a GPU filter about colour, live (no project save): the
// sequence's working colour space and tone mapping, and the colour space of
// the clip that carries the effect (docs/UXP.md, "Live colour from the
// effect"). ProMatch_GPU.cpp reads it when Premiere makes a filter instance
// and while frames render, and
//  - writes it to <data>/live/<link>.json for the panel, which checks the
//    saved project's colour setup against it (build 24);
//  - while a file named live-colour exists in the data folder, also writes it
//    in full to effect.log ("live seq ...", "live clip ..."), each distinct
//    line once: the probe of build 23.
//
// Header-only, and it needs the Premiere SDK headers, so only the GPU filter
// includes it (the CPU effect is built against the After Effects SDK).
#pragma once

#include <chrono>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <map>
#include <mutex>
#include <string>

#include "PrSDKColorManagementSuite.h"
#include "PrSDKColorProfile.h"
#include "PrSDKMemoryManagerSuite.h"
#include "PrSDKSequenceInfoSuite.h"
#include "PrSDKVideoSegmentProperties.h"
#include "PrSDKVideoSegmentSuite.h"
#include "SPBasic.h"

#include "lut_engine.h"

namespace pmlive {

// True while <data>/live-colour exists (looked at every 2 s at most: Render asks on each frame).
inline bool wanted() {
    static std::mutex mu;
    static std::chrono::steady_clock::time_point checked;
    static bool on = false, ever = false;
    std::lock_guard<std::mutex> lock(mu);
    const auto now = std::chrono::steady_clock::now();
    if (!ever || now - checked > std::chrono::seconds(2)) {
        ever = true;
        checked = now;
        on = pm::fileExists(pm::dataPath(L"live-colour"));
    }
    return on;
}

inline void appendUtf8(std::string& out, uint32_t c) {
    if (c < 0x80) out += char(c);
    else if (c < 0x800) { out += char(0xC0 | (c >> 6)); out += char(0x80 | (c & 0x3F)); }
    else if (c < 0x10000) { out += char(0xE0 | (c >> 12)); out += char(0x80 | ((c >> 6) & 0x3F)); out += char(0x80 | (c & 0x3F)); }
    else { out += char(0xF0 | (c >> 18)); out += char(0x80 | ((c >> 12) & 0x3F)); out += char(0x80 | ((c >> 6) & 0x3F)); out += char(0x80 | (c & 0x3F)); }
}

// UTF-16 code units (either byte order) to UTF-8, up to a NUL.
inline std::string utf16ToUtf8(const unsigned char* p, size_t bytes, bool bigEndian) {
    std::string out;
    uint32_t high = 0;
    for (size_t i = 0; i + 1 < bytes; i += 2) {
        const uint32_t u = bigEndian ? (uint32_t(p[i]) << 8 | p[i + 1]) : (uint32_t(p[i + 1]) << 8 | p[i]);
        if (!u) break;
        if (u >= 0xD800 && u < 0xDC00) { high = u; continue; }
        if (u >= 0xDC00 && u < 0xE000 && high) appendUtf8(out, 0x10000 + ((high - 0xD800) << 10) + (u - 0xDC00));
        else appendUtf8(out, u);
        high = 0;
    }
    return out;
}

// For one log line: no quotes, backslashes or control characters, and not too long.
inline std::string tidy(const std::string& s, size_t max) {
    std::string o;
    for (const char c : s) {
        if (o.size() >= max) { o += "..."; break; }
        o += (unsigned char)c < 32 ? ' ' : c == '"' ? '\'' : c;
    }
    return o;
}

// The description in an ICC profile ('desc' tag: v2 text, or v4 'mluc'), "" if none.
inline std::string iccName(const unsigned char* p, size_t n) {
    auto be32 = [&](size_t at) -> uint32_t {
        return at + 4 <= n ? uint32_t(p[at]) << 24 | uint32_t(p[at + 1]) << 16 | uint32_t(p[at + 2]) << 8 | p[at + 3] : 0;
    };
    const uint32_t tags = be32(128);
    for (uint32_t i = 0; i < tags && i < 200; i++) {
        const size_t entry = 132 + size_t(i) * 12;
        if (be32(entry) != 0x64657363) continue;  // 'desc'
        const size_t at = be32(entry + 4), size = be32(entry + 8);
        if (at + size > n || size < 16) return std::string();
        const uint32_t type = be32(at);
        if (type == 0x64657363) {  // textDescriptionType: ASCII count, then the text
            const size_t len = be32(at + 8);
            if (at + 12 + len > n) return std::string();
            return std::string((const char*)p + at + 12, strnlen((const char*)p + at + 12, len));
        }
        if (type == 0x6D6C7563 && be32(at + 8) >= 1) {  // 'mluc': the first record, UTF-16BE
            const size_t len = be32(at + 20), off = be32(at + 24);
            if (at + off + len > n) return std::string();
            return utf16ToUtf8(p + at + off, len, true);
        }
        return std::string();
    }
    return std::string();
}

inline const char* typeName(PrSDKColorSpaceType t) {
    switch (t) {
        case kPrSDKColorSpaceType_Undefined: return "undefined";
        case kPrSDKColorSpaceType_ICC: return "ICC";
        case kPrSDKColorSpaceType_LUT: return "LUT";
        case kPrSDKColorSpaceType_SEITags: return "SEI";
        case kPrSDKColorSpaceType_MXFTags: return "MXF";
        case kPrSDKColorSpaceType_Predefined: return "predefined";
        default: return "?";
    }
}

// What one look at Premiere gave: the sequence's colour settings and the clip
// that carries the effect. Every field is as reported; a call that failed
// leaves its error code instead.
struct Reading {
    // Sequence (PrSDKSequenceInfoSuite, PrSDKColorManagementSuite)
    std::string note;  // why there is nothing, when the suites weren't there
    prSuiteError workingError = suiteError_NoError;
    std::string id;    // the working space's opaque ID, hex
    PrSDKColorSpaceType type = kPrSDKColorSpaceType_Undefined;
    prSuiteError codesError = suiteError_Fail;
    int primaries = 0, transfer = 0, matrix = 0, bits = 0;
    bool full = false, rgb = false, scene = false;
    const char* iccKind = "none";  // "own", "equivalent", "none", or "not read"
    int iccSize = 0;
    std::string icc;  // the profile's description
    prSuiteError toneMapError = suiteError_Fail, gammaError = suiteError_Fail, whiteError = suiteError_Fail, interpError = suiteError_Fail;
    bool toneMap = false;
    int gamma = 0, white = 0, interp = 0;
    // Clip (PrSDKVideoSegmentSuite)
    std::string clipNote;
    std::string owner, name, input;  // node types, and the clip's name
    const char* nameEncoding = "none";
    const char* streamEncoding = "none";
    int inputs = 0;
    std::string stream, sequence, inputLut;  // the media node's properties, as given (JSON)
};

// "ACEScct" from {"baseColorProfile":{"colorProfileName":"ACEScct"},...}; "" if it isn't there.
inline std::string profileName(const std::string& json) {
    const std::string key = "\"colorProfileName\":\"";
    const size_t a = json.find(key);
    if (a == std::string::npos) return std::string();
    const size_t b = json.find('"', a + key.size());
    return b == std::string::npos ? std::string() : json.substr(a + key.size(), b - a - key.size());
}

// The sequence's colour settings as Premiere reports them now. `wantIcc`: also
// read the ICC profile for its name (up to 50 KB, so only when it's needed).
inline void readSequence(Reading& r, SPBasicSuite* sp, PrSDKMemoryManagerSuite* mm, PrTimelineID timeline, bool wantIcc) {
    if (!sp) { r.note = "no suites"; return; }
    const PrSDKSequenceInfoSuite* seq = nullptr;
    if (sp->AcquireSuite(kPrSDKSequenceInfoSuite, kPrSDKSequenceInfoSuiteVersion, (const void**)&seq) != 0 || !seq) {
        r.note = "no Sequence Info Suite v" + std::to_string(kPrSDKSequenceInfoSuiteVersion);
        return;
    }
    PrSDKColorSpaceID id = {};
    r.workingError = seq->GetWorkingColorSpace(timeline, &id);
    if (r.workingError == suiteError_NoError) {
        char buf[48];
        std::snprintf(buf, sizeof buf, "%016llx%016llx", (unsigned long long)id.opaque[0], (unsigned long long)id.opaque[1]);
        r.id = buf;
        const PrSDKColorManagementSuite* cm = nullptr;
        if (sp->AcquireSuite(kPrSDKColorManagementSuite, kPrSDKColorManagementSuiteVersion, (const void**)&cm) != 0 || !cm) {
            r.note = "no Color Management Suite";
        } else {
            cm->GetColorSpaceTypeForColorSpace(&id, &r.type);
            // The codes, asked for whatever the type says: an error here is an answer too.
            prSEIColorCodesRec sei;
            r.codesError = cm->GetSEIColorCodesForColorSpace(&id, &sei);
            if (r.codesError == suiteError_NoError) {
                r.primaries = (int)sei.colorPrimariesCode;
                r.transfer = (int)sei.transferCharacteristicCode;
                r.matrix = (int)sei.matrixEquationsCode;
                r.bits = (int)sei.bitDepth;
                r.full = !!sei.isFullRange;
                r.rgb = !!sei.isRGB;
                r.scene = !!sei.isSceneReferred;
            }
            // An ICC profile (its own, or an equivalent) carries a name, which the codes don't.
            PrSDKColorSpaceID icc = id;
            prBool has = r.type == kPrSDKColorSpaceType_ICC;
            const bool own = !!has;
            if (!has && cm->HasICCEquivalentColorSpaceForColorSpace(&id, &has) == suiteError_NoError && has) {
                if (cm->GetICCEquivalentColorSpaceForColorSpace(&id, &icc) != suiteError_NoError) has = 0;
            }
            if (has && !wantIcc) {
                r.iccKind = "not read";
            } else if (has) {
                r.iccKind = own ? "own" : "equivalent";
                csSDK_int32 size = 0;
                if (cm->GetICCProfileSizeForColorSpace(&icc, &size) == suiteError_NoError && size > 132 && size < (8 << 20) && mm) {
                    r.iccSize = (int)size;
                    if (PrMemoryPtr mem = mm->NewPtrClear((csSDK_uint32)size)) {
                        if (cm->GetICCProfileForColorSpace(&icc, mem) == suiteError_NoError) r.icc = iccName((const unsigned char*)mem, (size_t)size);
                        mm->PrDisposePtr(mem);
                    }
                }
            }
            sp->ReleaseSuite(kPrSDKColorManagementSuite, kPrSDKColorManagementSuiteVersion);
        }
    }
    prBool toneMap = 0;
    csSDK_uint32 gamma = 0, white = 0, interp = 0;
    r.toneMapError = seq->GetAutoToneMapEnabled(timeline, &toneMap);
    r.gammaError = seq->GetSDRGamma(timeline, &gamma);
    r.whiteError = seq->GetGraphicsWhiteLuminance(timeline, &white);
    r.interpError = seq->GetLUTInterpolationMethod(timeline, &interp);
    r.toneMap = !!toneMap;
    r.gamma = (int)gamma;
    r.white = (int)white;
    r.interp = (int)interp;
    sp->ReleaseSuite(kPrSDKSequenceInfoSuite, kPrSDKSequenceInfoSuiteVersion);
}

// The sequence part as one line of text, for the log.
inline std::string sequenceLine(const Reading& r) {
    if (!r.note.empty() && r.id.empty() && r.workingError == suiteError_NoError) return r.note;
    char buf[320];
    std::string out;
    if (r.workingError != suiteError_NoError) {
        std::snprintf(buf, sizeof buf, "working: error %d", (int)r.workingError);
        out = buf;
    } else {
        std::snprintf(buf, sizeof buf, "working: id=%s type=%s(%d)", r.id.c_str(), typeName(r.type), (int)r.type);
        out = buf;
        if (!r.note.empty()) out += " (" + r.note + ")";
        if (r.codesError == suiteError_NoError)
            std::snprintf(buf, sizeof buf, " primaries=%d transfer=%d matrix=%d bits=%d %s %s %s", r.primaries, r.transfer, r.matrix, r.bits,
                          r.full ? "full" : "narrow", r.rgb ? "RGB" : "YCC", r.scene ? "scene" : "display");
        else
            std::snprintf(buf, sizeof buf, " codes: error %d", (int)r.codesError);
        out += buf;
        std::snprintf(buf, sizeof buf, " icc=%s size=%d name=\"%s\"", r.iccKind, r.iccSize, tidy(r.icc, 80).c_str());
        out += buf;
    }
    auto number = [&](const char* label, prSuiteError err, long value) {
        if (err == suiteError_NoError) std::snprintf(buf, sizeof buf, " %s=%ld", label, value);
        else std::snprintf(buf, sizeof buf, " %s: error %d", label, (int)err);
        out += buf;
    };
    number("autoToneMap", r.toneMapError, r.toneMap ? 1 : 0);
    number("sdrGamma", r.gammaError, r.gamma);
    number("graphicsWhite", r.whiteError, r.white);
    number("lutInterpolation", r.interpError, r.interp);
    return out;
}

// A node property as UTF-8, and how it arrived ("utf16", "bytes", or "none").
inline std::string nodeString(PrSDKVideoSegmentSuite* vs, PrSDKMemoryManagerSuite* mm, csSDK_int32 node, const char* key, const char** encoding) {
    PrMemoryPtr mem = nullptr;
    *encoding = "none";
    if (vs->GetNodeProperty(node, key, &mem) != suiteError_NoError || !mem) return std::string();
    const size_t n = mm->GetPtrSize(mem);
    std::string out;
    if (n >= 2 && mem[0] != 0 && mem[1] == 0) {
        *encoding = "utf16";
        out = utf16ToUtf8((const unsigned char*)mem, n, false);
    } else {
        *encoding = "bytes";
        out.assign(mem, strnlen(mem, n));
    }
    mm->PrDisposePtr(mem);
    return out;
}

inline std::string nodeType(PrSDKVideoSegmentSuite* vs, csSDK_int32 node) {
    char type[kMaxNodeTypeStringSize] = {};
    prPluginID hash = {};
    csSDK_int32 flags = 0;
    if (vs->GetNodeInfo(node, type, &hash, &flags) != suiteError_NoError) return "?";
    type[kMaxNodeTypeStringSize - 1] = 0;
    // "RenderableNodeMediaImpl" -> "Media"
    std::string t = type;
    if (t.compare(0, 14, "RenderableNode") == 0) t.erase(0, 14);
    if (!t.empty() && t[0] == '_') t.erase(0, 1);
    if (t.size() > 4 && t.compare(t.size() - 4, 4, "Impl") == 0) t.erase(t.size() - 4);
    return t;
}

// The clip that owns the effect node, and its media's colour properties.
inline void readClip(Reading& r, PrSDKVideoSegmentSuite* vs, PrSDKMemoryManagerSuite* mm, csSDK_int32 effectNode) {
    if (!vs || !mm) { r.clipNote = "no Video Segment Suite"; return; }
    const char* enc = "none";
    csSDK_int32 owner = 0;
    const prSuiteError oe = vs->AcquireOperatorOwnerNodeID(effectNode, &owner);
    if (oe != suiteError_NoError || !owner) { r.clipNote = "no owner node (error " + std::to_string((int)oe) + ")"; return; }
    r.owner = nodeType(vs, owner);
    // The effect node's own ClipName is empty in 27.0; the clip node has it.
    r.name = nodeString(vs, mm, owner, kVideoSegmentProperty_Effect_ClipName, &r.nameEncoding);
    csSDK_int32 inputs = 0;
    vs->GetNodeInputCount(owner, &inputs);
    r.inputs = (int)inputs;
    csSDK_int32 media = 0;
    PrTime offset = 0;
    const prSuiteError me = inputs > 0 ? vs->AcquireInputNodeID(owner, 0, &offset, &media) : suiteError_Fail;
    if (me == suiteError_NoError && media) {
        r.input = nodeType(vs, media);
        r.stream = nodeString(vs, mm, media, kVideoSegmentProperty_Media_StreamColorSpace, &r.streamEncoding);
        r.sequence = nodeString(vs, mm, media, kVideoSegmentProperty_Media_SequenceColorSpace, &enc);
        r.inputLut = nodeString(vs, mm, media, kVideoSegmentProperty_Media_StreamInputLUTID, &enc);
        vs->ReleaseVideoNodeID(media);
    } else {
        r.clipNote = "input0: none (error " + std::to_string((int)me) + ")";
    }
    vs->ReleaseVideoNodeID(owner);
}

// The clip part as one line of text, for the log.
inline std::string clipLine(const Reading& r) {
    if (r.owner.empty()) return r.clipNote;
    std::string out = "owner=" + r.owner + " name=\"" + tidy(r.name, 80) + "\" (" + r.nameEncoding + ") inputs=" + std::to_string(r.inputs);
    if (r.input.empty()) return out + " " + r.clipNote;
    out += " input0=" + r.input + " stream=\"" + tidy(r.stream, 360) + "\" (" + r.streamEncoding + ")";
    out += " sequence=\"" + tidy(r.sequence, 200) + "\" inputLut=\"" + tidy(r.inputLut, 80) + "\"";
    return out;
}

// ------------------------------------------------------------ the record
// What the panel reads (src/core/live.ts): <data>/live/<link>.json, one per
// Link number, which only the clips of one Apply share. Written when what it
// says changes, and otherwise once a second at most while the clip renders,
// so `at` (ms since 1970) tells the panel how fresh the reading is.

inline std::string jsonText(const std::string& s, size_t max) {
    std::string o;
    for (const char c : s) {
        if (o.size() >= max) break;
        if (c == '"' || c == '\\') { o += '\\'; o += c; }
        else if ((unsigned char)c < 32) o += ' ';
        else o += c;
    }
    return o;
}

// The record without its time: what is compared to see whether anything changed.
inline std::string recordBody(const Reading& r, long link, int build) {
    char buf[200];
    std::string o = "\"v\":1,\"build\":" + std::to_string(build) + ",\"link\":" + std::to_string(link);
    o += ",\"working\":{\"name\":\"" + jsonText(profileName(r.sequence), 120) + "\",\"icc\":\"" + jsonText(r.icc, 120) + "\",\"type\":\"" + typeName(r.type) + "\"";
    if (r.workingError == suiteError_NoError && r.codesError == suiteError_NoError) {
        std::snprintf(buf, sizeof buf, ",\"primaries\":%d,\"transfer\":%d,\"matrix\":%d,\"full\":%s,\"rgb\":%s,\"scene\":%s", r.primaries, r.transfer, r.matrix,
                      r.full ? "true" : "false", r.rgb ? "true" : "false", r.scene ? "true" : "false");
        o += buf;
    }
    o += "}";
    if (r.toneMapError == suiteError_NoError) o += std::string(",\"autoToneMap\":") + (r.toneMap ? "true" : "false");
    if (r.gammaError == suiteError_NoError) o += ",\"sdrGamma\":" + std::to_string(r.gamma);
    if (r.whiteError == suiteError_NoError) o += ",\"graphicsWhite\":" + std::to_string(r.white);
    o += ",\"clip\":{\"name\":\"" + jsonText(r.name, 200) + "\",\"input\":\"" + jsonText(r.input, 40) + "\",\"stream\":\"" + jsonText(profileName(r.stream), 120) + "\"}";
    return o;
}

// Write link's record if it says something new, or the last one is over a second old.
inline void writeRecord(long link, const std::string& body) {
    if (link <= 0) return;
    struct Last { std::string body; std::chrono::steady_clock::time_point at; };
    static std::mutex mu;
    static std::map<long, Last> last;
    const auto now = std::chrono::steady_clock::now();
    {
        std::lock_guard<std::mutex> lock(mu);
        if (last.size() > 500) last.clear();
        Last& l = last[link];
        if (l.body == body && now - l.at < std::chrono::seconds(1)) return;
        l.body = body;
        l.at = now;
    }
    const long long ms = std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::system_clock::now().time_since_epoch()).count();
    pm::writeDataText(L"live", std::to_wstring(link) + L".json", "{" + body + ",\"at\":" + std::to_string(ms) + "}\n");
}

}  // namespace pmlive
