// ProMatch effect: shared between ProMatch.cpp and the PiPL (ProMatchPiPL.r),
// so keep it preprocessor-only.
#pragma once

#define PM_NAME        "ProMatch"
#define PM_MATCH_NAME  "PRMT ProMatch"
#define PM_CATEGORY    "Color Correction"

#define PM_MAJOR 1
#define PM_MINOR 0
#define PM_BUG   0
#define PM_BUILD 24
// PF_VERSION(1, 0, 0, PF_Stage_DEVELOP, PM_BUILD) = 524288 + PM_BUILD; the PiPL takes it as
// AE_Effect_Version, and ProMatch.cpp refuses to compile when the two are out of step.
#define PM_VERSION_PACKED 524312

// Parameter indices (0 is the input layer). The GPU filter reads them too.
// Build 7 dropped the visible Match ID (index 1 before): the ID now travels
// in the LUT text, so Effect Controls shows Amount only.
#define PM_PARAM_AMOUNT   1
#define PM_PARAM_LUT      2
// Build 10+: two rows after those (so build-7 instances keep their indices):
// "LUT" with a button showing the LUT's file name (click to change it), and
// Edit LUT. Builds 8 and 9 were test builds (a lone button; a group).
#define PM_PARAM_PICK      3
#define PM_PARAM_EDIT      4
// Build 13+: "Link", after those (same reason). The UXP panel sets it to
// pick <data>/links/<link>.pmlut (lut_engine.h linked LUTs); 0 = none, the
// LUT parameter alone. Not shown in Effect Controls.
#define PM_PARAM_LINK      5

// Global out flags. PiPL and GlobalSetup must agree, or After Effects
// refuses the plug-in.
//   PF_OutFlag_PIX_INDEPENDENT (1 << 10)
//   PF_OutFlag_SEND_UPDATE_PARAMS_UI (1 << 26): to label the button with the LUT's name
//   PF_OutFlag_SEQUENCE_DATA_NEEDS_FLATTENING (1 << 4): build 17+, so Premiere
//     saves the sequence data (the linked LUT) through the flatten calls
#define PM_OUTFLAGS  0x04000410
//   PF_OutFlag2_SUPPORTS_THREADED_RENDERING (1 << 27)
//   PF_OutFlag2_SUPPORTS_GET_FLATTENED_SEQUENCE_DATA (1 << 23): required with
//     NEEDS_FLATTENING and threaded rendering
#define PM_OUTFLAGS2 0x08800000
