// license:BSD-3-Clause
// copyright-holders:Web MAME Arcade
/***************************************************************************

    netplay.h

    Delay-based lockstep hook for the Web MAME Arcade browser core (T20).
    The C ABI below is consumed by scripts/resources/emscripten/netplay_post.js
    and, through it, by the typed wrapper in packages/web/src/core/.

***************************************************************************/

#ifndef MAME_EMU_NETPLAY_H
#define MAME_EMU_NETPLAY_H

#pragma once

#include <cstdint>

class ioport_field;
class running_machine;

#if defined(__EMSCRIPTEN__)
#include <emscripten.h>
#define NETPLAY_API extern "C" EMSCRIPTEN_KEEPALIVE
#else
#define NETPLAY_API extern "C"
#endif

// C ABI exported to JavaScript. Identical numbers on every peer (docs/02).
NETPLAY_API void     netplay_enable(void);
NETPLAY_API void     netplay_set_inputs(uint32_t frame, uint16_t p1, uint16_t p2, uint16_t p3, uint16_t p4);
NETPLAY_API int      netplay_ready(uint32_t frame);
NETPLAY_API void     netplay_step(uint32_t frame);
NETPLAY_API int      netplay_state_size(void);
NETPLAY_API int      netplay_save_state(uint8_t *buf);
NETPLAY_API int      netplay_load_state(const uint8_t *buf);
NETPLAY_API void     netplay_set_frame(uint32_t frame);
NETPLAY_API uint32_t netplay_hash(void);
// T40 rollback: suppress driver video rendering while re-simulating frames the
// player already saw, and force a render of the corrected current frame when the
// re-simulation finishes. Rendering is read-only; suppressing it never changes
// machine state.
NETPLAY_API void     netplay_set_silent(int on);
NETPLAY_API void     netplay_render_now(void);
// T32b: read `len` bytes of RAM from a CPU's address space (score reads). A
// direct-pointer read that refuses handler-mapped addresses, so it never runs a
// side-effecting read handler; never steps the machine. Returns bytes read, -1.
NETPLAY_API int      netplay_read_bytes(const char *cpu, const char *space, uint32_t addr, uint8_t *out, int len);
// T46 diagnostic: write a one-line human-readable scheduler/frame-gate state into
// `out` (NUL-terminated), returning the byte count. Read-only; never steps.
NETPLAY_API int      netplay_debug_info(uint8_t *out, int maxlen);
// T46 diagnostic: write a multi-line dump of the scheduler's transient (unsaved)
// state (basetime, callback timer, timer lists, quanta, execute list).
NETPLAY_API int      netplay_debug_state(uint8_t *out, int maxlen);

// Internal hooks used by the patched emulation core (machine.cpp, ioport.cpp).
bool netplay_input_active();
// Rotary controls and trackballs: true when the field is driven by the injected inputs (so the
// local OSD must not be read), and whether a direction is held this frame.
bool netplay_dial_bound(ioport_field const &field);
bool netplay_dial_pressed(ioport_field const &field, bool increment);
// Turn-taking games run as cocktail cabinets online, so that each player uses their
// own controls; true when the driver must not turn the picture for player two.
bool netplay_keep_upright();
bool netplay_is_silent();
void netplay_present_frame();
uint32_t netplay_next_frame();
bool netplay_try_run_frame(running_machine &machine, uint32_t frame);

#endif // MAME_EMU_NETPLAY_H
