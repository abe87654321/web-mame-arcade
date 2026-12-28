// license:BSD-3-Clause
// copyright-holders:Web MAME Arcade
/***************************************************************************

    netplay.cpp

    Minimal delay-based lockstep core for the browser build (T20):
    - one frame is stepped only when every player's input for it is present;
    - inputs are injected into ioport fields, never read from the local OSD;
    - state save/load goes through save_manager's in-memory buffer;
    - netplay_hash() is a CRC32 of the full registered machine state (the
      save_manager buffer), a fully-initialised superset of main RAM.

    The emulation path must stay byte-identical on every peer: no wall clock,
    no random, no locale. The game frame period comes from the screen device.

***************************************************************************/

#include "emu.h"
#include "screen.h"
#include "video.h"
#include "endianness.h"

#include "netplay.h"

#include <algorithm>
#include <array>
#include <cstdio>
#include <cstring>
#include <map>
#include <string>
#include <vector>

namespace {

// Active player masks for a frame, indexed 0..3.
using frame_inputs = std::array<uint16_t, 4>;

// Bound ioport fields per [player][bit]; bits 0-11 are defined by the wire
// contract (docs/contracts/input-packet.md), 12-15 reserved.
using field_table = std::array<std::array<std::vector<ioport_field *>, 12>, 4>;

bool s_active = false;
// Set by netplay_enable() even before the machine exists, so a netplay build
// can be armed at load and activated on the first main-loop tick (docs/03).
bool s_arm_requested = false;
// T40: while true, the main loop skips OSD presentation for frames that
// rollback is re-simulating (the player has already seen them). The driver's
// draw still runs, because screen partial-update state is part of the save
// buffer (and therefore the cross-peer hash).
bool s_silent = false;
uint32_t s_next_frame = 0;
std::map<uint32_t, frame_inputs> s_pending;
field_table s_fields;
// Flat list of every bound field, and the unique ports they belong to (for the
// T46 diagnostic dump and for carrying the live input state in snapshots).
std::vector<ioport_field *> s_bound;
std::vector<ioport_port *> s_ports;

// Rotary joysticks (IPT_POSITIONAL, e.g. the SNK LS-30 of Guerrilla War) stepped
// by wire bits: B5 turns one way (MAME's decrement), B6 the other. MAME reads
// these from the local keyboard, whose default keys (Z/X, N/M) are also our
// default fire keys, so an unbound dial turns on one peer only and desyncs.
// Trackballs (Gridlee) work the same way, one binding per axis, rolled by the
// direction bits (T74).
struct dial_binding
{
	ioport_field *field;
	int player;
	int dec_bit;
	int inc_bit;
	bool dec;
	bool inc;
};
std::vector<dial_binding> s_dials;

dial_binding *find_dial(ioport_field const &field)
{
	for (dial_binding &dial : s_dials)
		if (dial.field == &field)
			return &dial;
	return nullptr;
}

// Cap how far ahead of the step clock inputs may be buffered. Bounding by frame
// distance (not by entry count) keeps the refusal identical on every peer: an
// arrival-order-dependent count bound could refuse different frames on
// different peers and deadlock the lockstep.
constexpr uint32_t MAX_FRAME_LOOKAHEAD = 256;

running_machine *current_machine()
{
#if defined(__EMSCRIPTEN__)
	return running_machine::emscripten_get_running_machine();
#else
	return nullptr;
#endif
}

// Which wire player slot a field belongs to. Controller types use the player
// set by PORT_PLAYER; start/coin are numbered per player in the TYPE
// (IPT_START1..10 / IPT_COIN1..12), because some drivers (e.g. Konami's
// KONAMI8_SYSTEM_10 used by jackal) declare START2/COIN2 without PORT_PLAYER,
// leaving field.player() at 0 — player two then could never coin or start.
int wire_player(ioport_field &field)
{
	ioport_type const type = field.type();
	if (type >= IPT_START1 && type <= IPT_START10)
		return int(type) - int(IPT_START1);
	if (type >= IPT_COIN1 && type <= IPT_COIN12)
		return int(type) - int(IPT_COIN1);
	return field.player();
}

// The wire bits that step a relative control, as {decrement, increment}; {-1, -1}
// when the field is not one.
std::pair<int, int> dial_bits(ioport_field &field)
{
	switch (field.type())
	{
	case IPT_POSITIONAL:
	case IPT_POSITIONAL_V:   return { 8, 9 };
	case IPT_TRACKBALL_X:    return { 2, 3 };
	case IPT_TRACKBALL_Y:    return { 0, 1 };
	default:                 return { -1, -1 };
	}
}

// Games where two players take turns. As an upright cabinet (the default) the
// board reads player one's controls for both of them, so player two's own are
// dead. Its cocktail setting reads each player's controls on their turn, but also
// turns the picture round for the player across the table. Online both sit
// upright, so the drivers skip that while s_own_controls is set (T74). Turning the
// finished picture back instead gives Gridlee the wrong colours: it changes
// palettes by screen line.
constexpr char const *TURN_TAKING_DRIVERS[] = { "gridlee", "commando", "rygar" };
bool s_own_controls = false;

void select_own_controls(running_machine &machine)
{
	s_own_controls = false;
	if (std::none_of(std::begin(TURN_TAKING_DRIVERS), std::end(TURN_TAKING_DRIVERS),
			[&machine] (char const *name) { return !std::strcmp(machine.system().name, name); }))
		return;

	for (auto const &port : machine.ioport().ports())
	{
		simple_list<ioport_field> &fields =
				const_cast<simple_list<ioport_field> &>(port.second->fields());
		for (ioport_field &field : fields)
		{
			if (field.type() != IPT_DIPSWITCH || field.name() != "Cabinet")
				continue;
			for (ioport_setting const &setting : field.settings())
			{
				if (std::strcmp(setting.name(), "Cocktail"))
					continue;
				field.live().value = setting.value();
				// the board may read its switches before the first input update
				port.second->update_defvalue(false);
				s_own_controls = true;
			}
		}
	}
}

// Map an ioport field to its wire bit, or -1 if it is not a player control.
int bit_for_field(ioport_field &field)
{
	ioport_type const type = field.type();
	int const player = wire_player(field);
	if (player < 0 || player > 3)
		return -1;
	switch (type)
	{
	case IPT_JOYSTICK_UP:    return 0;
	case IPT_JOYSTICK_DOWN:  return 1;
	case IPT_JOYSTICK_LEFT:  return 2;
	case IPT_JOYSTICK_RIGHT: return 3;
	case IPT_BUTTON1:        return 4;
	case IPT_BUTTON2:        return 5;
	case IPT_BUTTON3:        return 6;
	case IPT_BUTTON4:        return 7;
	case IPT_BUTTON5:        return 8;
	case IPT_BUTTON6:        return 9;
	default: break;
	}
	if (type == ioport_type(IPT_START1 + player))
		return 10;
	if (type == ioport_type(IPT_COIN1 + player))
		return 11;
	return -1;
}

void build_bindings(running_machine &machine)
{
	for (auto &slot : s_fields)
		for (auto &bits : slot)
			bits.clear();
	s_bound.clear();
	s_ports.clear();
	s_dials.clear();

	for (auto const &port : machine.ioport().ports())
	{
		simple_list<ioport_field> &fields =
				const_cast<simple_list<ioport_field> &>(port.second->fields());
		for (ioport_field &field : fields)
		{
			int const bit = bit_for_field(field);
			int const player = wire_player(field);
			if (bit >= 0 && player >= 0 && player <= 3)
			{
				s_fields[player][bit].push_back(&field);
				s_bound.push_back(&field);
				ioport_port *p = &field.port();
				if (std::find(s_ports.begin(), s_ports.end(), p) == s_ports.end())
					s_ports.push_back(p);
			}
		}
	}

	// Second pass, once every button is known: a dial only takes B5/B6, and a
	// trackball the directions, when the game has no such controls for that player.
	for (auto const &port : machine.ioport().ports())
	{
		simple_list<ioport_field> &fields =
				const_cast<simple_list<ioport_field> &>(port.second->fields());
		for (ioport_field &field : fields)
		{
			auto const [dec_bit, inc_bit] = dial_bits(field);
			if (dec_bit < 0)
				continue;
			int const player = field.player();
			if (player < 0 || player > 3 || field.live().analog == nullptr)
				continue;
			if (s_fields[player][dec_bit].empty() && s_fields[player][inc_bit].empty())
				s_dials.push_back(dial_binding{ &field, player, dec_bit, inc_bit, false, false });
		}
	}
}

// Bytes the netplay snapshot appends after MAME's save buffer to carry each bound
// field's externally-set value and live state. None of it is in MAME's save
// buffer, yet it seeds switch edges / impulses, so without it the first frame
// after a load differs. Layout per field: digital(u8) value(u32) impulse(u8)
// last(u8) toggle(u8) joydir(u8) lockout(u8) = 10 bytes.
constexpr int LIVE_BYTES_PER_FIELD = 10;
// Per port: digital(u32) outputvalue(u32). ioport_port::read() returns the
// cached m_live->digital (recomputed once per frame), so it too must round-trip.
constexpr int LIVE_BYTES_PER_PORT = 8;
// Per dial: dec(u8) inc(u8) accum(u32) previous(u32) previousanalog(u32)
// lastdigital(u8). The dial position lives only in analog_field.
constexpr int LIVE_BYTES_PER_DIAL = 15;
int live_state_bytes()
{
	return int(s_bound.size()) * LIVE_BYTES_PER_FIELD + int(s_ports.size()) * LIVE_BYTES_PER_PORT +
			int(s_dials.size()) * LIVE_BYTES_PER_DIAL;
}

void put_u32(uint8_t *&out, uint32_t value)
{
	for (int shift = 0; shift < 32; shift += 8)
		*out++ = uint8_t(value >> shift);
}

uint32_t get_u32(uint8_t const *&in)
{
	uint32_t value = 0;
	for (int shift = 0; shift < 32; shift += 8)
		value |= uint32_t(*in++) << shift;
	return value;
}

// Activate netplay once a machine exists. Safe to call before the machine has
// been constructed: the request is remembered until activation is retried.
void try_activate()
{
	if (s_active)
		return;
	running_machine *machine = current_machine();
	if (machine == nullptr)
		return;
	build_bindings(*machine);
	select_own_controls(*machine);
	s_active = true;
	s_next_frame = 0;
}

void inject(frame_inputs const &inputs)
{
	for (int player = 0; player < 4; ++player)
	{
		uint16_t const mask = inputs[player];
		for (int bit = 0; bit < 12; ++bit)
		{
			ioport_value const value = (mask >> bit) & 1;
			for (ioport_field *field : s_fields[player][bit])
				field->set_value(value);
		}
	}
	for (dial_binding &dial : s_dials)
	{
		uint16_t const mask = inputs[dial.player];
		dial.dec = ((mask >> dial.dec_bit) & 1) != 0;
		dial.inc = ((mask >> dial.inc_bit) & 1) != 0;
	}
}

// Run the timers that are already due. Device resets leave zero-delay temporary
// timers pending at time 0 (Twin Cobra: input lines and a sound chip write). MAME
// refuses to save while such timers exist, because a load discards them: the line
// change is lost, and the line's event queue never schedules another timer. No CPU
// runs and no time passes here: timeslice() only executes due timers when the first
// one is due, exactly as the next frame would have started. Every stepped frame ends
// with none due, so this does nothing after frame 0 (T62).
void run_due_timers(running_machine &machine)
{
	device_scheduler &scheduler = machine.scheduler();
	if (machine.phase() == machine_phase::RUNNING && scheduler.first_timer()->expire() <= scheduler.time())
		scheduler.timeslice();
}

attotime frame_period(running_machine &machine)
{
	screen_device *screen = screen_device_enumerator(machine.root_device()).first();
	if (screen != nullptr)
		return screen->frame_period();
	return attotime(0, HZ_TO_ATTOSECONDS(60));
}

} // anonymous namespace


//-------------------------------------------------
//  netplay_input_active - true once netplay owns
//  the frame clock and reader thread input source
//-------------------------------------------------

bool netplay_input_active()
{
	// A netplay core is armed at load, before the first main-loop tick, so the
	// machine is frozen at boot and never free-runs ahead of the lockstep. This
	// is polled at the top of emscripten_main_loop, so the first tick activates
	// it before any frame can step (docs/03).
	if (!s_active && s_arm_requested)
		try_activate();
	return s_active;
}


//-------------------------------------------------
//  netplay_dial_bound - is this rotary control
//  driven by the injected inputs?
//-------------------------------------------------

bool netplay_dial_bound(ioport_field const &field)
{
	return netplay_input_active() && find_dial(field) != nullptr;
}


//-------------------------------------------------
//  netplay_dial_pressed - is the dial being turned
//  this frame, per the injected inputs?
//-------------------------------------------------

bool netplay_dial_pressed(ioport_field const &field, bool increment)
{
	dial_binding const *const dial = find_dial(field);
	return dial != nullptr && (increment ? dial->inc : dial->dec);
}


//-------------------------------------------------
//  netplay_keep_upright - true when a cocktail
//  board must not turn the picture for player two
//-------------------------------------------------

bool netplay_keep_upright()
{
	return netplay_input_active() && s_own_controls;
}


//-------------------------------------------------
//  netplay_is_silent - true while rollback is
//  re-simulating frames the player already saw
//-------------------------------------------------

bool netplay_is_silent()
{
	return s_silent;
}


//-------------------------------------------------
//  netplay_set_silent - suppress/restore rendering
//  during a rollback re-simulation (T40)
//-------------------------------------------------

void netplay_set_silent(int on)
{
	s_silent = on != 0;
}


//-------------------------------------------------
//  netplay_present_frame - commit textures + OSD
//  for the current frame
//
//  Presentation only: unlike video_manager::frame_update this does not touch
//  inputs, notifiers or throttling, so calling it once per stepped frame is
//  not part of the emulation timeline and cannot alter determinism.
//-------------------------------------------------

void netplay_present_frame()
{
	running_machine *machine = current_machine();
	if (machine != nullptr)
		machine->video().present_frame();
}


//-------------------------------------------------
//  netplay_render_now - draw the corrected current
//  frame after a silent re-simulation (T40)
//-------------------------------------------------

void netplay_render_now()
{
	if (current_machine() == nullptr)
		return;
	bool const was_silent = s_silent;
	s_silent = false;
	// The last re-simulated frame already drew its screen; only commit/present
	// the texture. Do not call update_now() here: partial-scan state is part of
	// the save buffer and must not depend on when presentation happens.
	netplay_present_frame();
	s_silent = was_silent;
}


//-------------------------------------------------
//  netplay_next_frame - frame the rAF loop should
//  attempt next
//-------------------------------------------------

uint32_t netplay_next_frame()
{
	return s_next_frame;
}


//-------------------------------------------------
//  netplay_enable - bind ioport fields once and
//  take over input; idempotent
//-------------------------------------------------

void netplay_enable()
{
	// May run before the machine is constructed (the JS glue arms a netplay core
	// during runtime init); try now and let netplay_input_active() retry.
	s_arm_requested = true;
	try_activate();
}


//-------------------------------------------------
//  netplay_set_inputs - record one frame's masks
//-------------------------------------------------

void netplay_set_inputs(uint32_t frame, uint16_t p1, uint16_t p2, uint16_t p3, uint16_t p4)
{
	netplay_enable();

	// The wire protocol repeats the last 8 frames; a duplicate for the same
	// frame must not let arrival order pick the effective input, and a frame the
	// clock has already stepped must be ignored.
	if (frame < s_next_frame || s_pending.find(frame) != s_pending.end())
		return;
	// Far ahead of the step clock: refuse rather than silently evict a frame the
	// gate still needs (a stall is visible; an eviction is a silent desync). The
	// distance bound is frame-based, so every peer refuses the same frames.
	if (frame > s_next_frame + MAX_FRAME_LOOKAHEAD)
		return;

	s_pending[frame] = frame_inputs{ p1, p2, p3, p4 };
}


//-------------------------------------------------
//  netplay_ready - every player's input present?
//-------------------------------------------------

int netplay_ready(uint32_t frame)
{
	return s_pending.find(frame) != s_pending.end() ? 1 : 0;
}


//-------------------------------------------------
//  netplay_try_run_frame - the frame gate: step one
//  real screen frame iff its inputs are present
//-------------------------------------------------

bool netplay_try_run_frame(running_machine &machine, uint32_t frame)
{
	auto pending = s_pending.find(frame);
	if (pending == s_pending.end())
		return false;

	frame_inputs const inputs = pending->second;
	s_pending.erase(pending);

	inject(inputs);

	device_scheduler &scheduler = machine.scheduler();
	attotime const stoptime = scheduler.time() + frame_period(machine);
	while (!machine.paused() && !machine.scheduled_event_pending() && scheduler.time() < stoptime)
		scheduler.timeslice();

	s_next_frame = frame + 1;
	return true;
}


//-------------------------------------------------
//  netplay_step - JS-driven single frame
//-------------------------------------------------

void netplay_step(uint32_t frame)
{
	running_machine *machine = current_machine();
	if (machine != nullptr)
		netplay_try_run_frame(*machine, frame);
}


//-------------------------------------------------
//  netplay_state_size - bytes needed by save/load
//-------------------------------------------------

int netplay_state_size()
{
	running_machine *machine = current_machine();
	if (machine == nullptr)
		return 0;
	return int(machine->save().buffer_size()) + live_state_bytes();
}


//-------------------------------------------------
//  netplay_save_state - snapshot into a JS buffer
//-------------------------------------------------

int netplay_save_state(uint8_t *buf)
{
	running_machine *machine = current_machine();
	if (machine == nullptr || buf == nullptr)
		return 0;
	run_due_timers(*machine);
	size_t const size = machine->save().buffer_size();
	if (machine->save().write_buffer(buf, size) != STATERR_NONE)
		return 0;
	uint8_t *out = buf + size;
	for (ioport_field *field : s_bound)
	{
		ioport_field_live &live = field->live();
		uint32_t const value = uint32_t(live.value);
		*out++ = field->digital_value() ? 1 : 0;
		*out++ = uint8_t(value);
		*out++ = uint8_t(value >> 8);
		*out++ = uint8_t(value >> 16);
		*out++ = uint8_t(value >> 24);
		*out++ = live.impulse;
		*out++ = live.last ? 1 : 0;
		*out++ = live.toggle ? 1 : 0;
		*out++ = uint8_t(live.joydir);
		*out++ = live.lockout ? 1 : 0;
	}
	for (ioport_port *port : s_ports)
	{
		ioport_port_live &live = port->live();
		uint32_t const digital = uint32_t(live.digital);
		uint32_t const outputvalue = uint32_t(live.outputvalue);
		*out++ = uint8_t(digital);
		*out++ = uint8_t(digital >> 8);
		*out++ = uint8_t(digital >> 16);
		*out++ = uint8_t(digital >> 24);
		*out++ = uint8_t(outputvalue);
		*out++ = uint8_t(outputvalue >> 8);
		*out++ = uint8_t(outputvalue >> 16);
		*out++ = uint8_t(outputvalue >> 24);
	}
	for (dial_binding const &dial : s_dials)
	{
		analog_field::tracking_state const state = dial.field->live().analog->get_tracking_state();
		*out++ = dial.dec ? 1 : 0;
		*out++ = dial.inc ? 1 : 0;
		put_u32(out, uint32_t(state.accum));
		put_u32(out, uint32_t(state.previous));
		put_u32(out, uint32_t(state.previousanalog));
		*out++ = state.lastdigital ? 1 : 0;
	}
	return 1;
}


//-------------------------------------------------
//  netplay_load_state - restore a JS buffer
//-------------------------------------------------

int netplay_load_state(uint8_t const *buf)
{
	running_machine *machine = current_machine();
	if (machine == nullptr || buf == nullptr)
		return 0;
	run_due_timers(*machine);
	size_t const size = machine->save().buffer_size();
	if (machine->save().read_buffer(buf, size) != STATERR_NONE)
		return 0;
	// read_buffer triggers postload; restore the externally-set value and live
	// input state afterwards so the first frame after the load computes the same
	// switch edges as the run that never stopped.
	uint8_t const *in = buf + size;
	for (ioport_field *field : s_bound)
	{
		ioport_field_live &live = field->live();
		bool const digital = (*in++ != 0);
		uint32_t const value = uint32_t(in[0]) | (uint32_t(in[1]) << 8) |
				(uint32_t(in[2]) << 16) | (uint32_t(in[3]) << 24);
		in += 4;
		field->set_value(digital ? 1 : 0);
		live.value = value;
		live.impulse = *in++;
		live.last = (*in++ != 0);
		live.toggle = (*in++ != 0);
		live.joydir = digital_joystick::direction_t(*in++);
		live.lockout = (*in++ != 0);
	}
	for (ioport_port *port : s_ports)
	{
		ioport_port_live &live = port->live();
		uint32_t const digital = uint32_t(in[0]) | (uint32_t(in[1]) << 8) |
				(uint32_t(in[2]) << 16) | (uint32_t(in[3]) << 24);
		uint32_t const outputvalue = uint32_t(in[4]) | (uint32_t(in[5]) << 8) |
				(uint32_t(in[6]) << 16) | (uint32_t(in[7]) << 24);
		in += 8;
		live.digital = digital;
		live.outputvalue = outputvalue;
	}
	for (dial_binding &dial : s_dials)
	{
		analog_field::tracking_state state;
		dial.dec = (*in++ != 0);
		dial.inc = (*in++ != 0);
		state.accum = s32(get_u32(in));
		state.previous = s32(get_u32(in));
		state.previousanalog = s32(get_u32(in));
		state.lastdigital = (*in++ != 0);
		dial.field->live().analog->set_tracking_state(state);
	}
	return 1;
}


//-------------------------------------------------
//  netplay_set_frame - resync the frame clock after
//  a state was restored at `frame`
//
//  netplay_load_state restores only the machine save buffer; the step clock and
//  the buffered inputs live in native statics and would otherwise keep the peer
//  ahead of where it just loaded, silently refusing every later input
//  (netplay_set_inputs drops frame < s_next_frame). Resume at frame + 1 and drop
//  ALL buffered inputs: they belong to the pre-snapshot timeline and, being
//  first-wins, a stale mask would otherwise be stepped. The JS driver re-supplies
//  every frame through netplay_set_inputs. Deterministic: depends only on frame.
//-------------------------------------------------

void netplay_set_frame(uint32_t frame)
{
	netplay_enable();
	s_next_frame = frame + 1;
	s_pending.clear();
}


//-------------------------------------------------
//  netplay_hash - CRC32 over the full registered
//  machine state (save_manager buffer)
//
//  A superset of main RAM that is guaranteed fully initialised; hashing the
//  raw memory regions instead would include uninitialised bytes from large
//  ROM regions and diverge across peers. Identical core build => identical
//  state => identical hash.
//-------------------------------------------------

uint32_t netplay_hash()
{
	running_machine *machine = current_machine();
	if (machine == nullptr)
		return 0;
	run_due_timers(*machine);

	save_manager &save = machine->save();
	size_t const size = save.buffer_size();
	if (size == 0)
		return 0;

	std::vector<uint8_t> buffer(size);
	if (save.write_buffer(buffer.data(), size) != STATERR_NONE)
		return 0;

	return uint32_t(util::crc32_creator::simple(buffer.data(), uint32_t(size)));
}


//-------------------------------------------------
//  netplay_read_bytes - read emulated memory for a
//  live score (T32b)
//
//  Reads the bytes through the address space's DIRECT host pointer, so no
//  read handler runs. This is deliberate: `read_byte` dispatches the mapped
//  read handler and some handlers mutate machine state (gridlee's
//  analog_port_r at 0x9500 updates save-state that feeds netplay_hash), which
//  would desync peers — the score read is wall-clock paced, NOT part of the
//  lockstep. A handler-mapped address (get_read_ptr == nullptr) is refused, so
//  only RAM-backed regions can be a score. `cpu` is a device tag (":maincpu"),
//  `space` an address-space name mapped to MAME's enum ("program"/"io").
//  For a wider-than-byte space (68k/V30 16-bit) the byte is selected from the
//  native element via the address's low bits + the space endianness (T50).
//  Only the WASM core calls this (current_machine() is null natively); the
//  verifier reads scores through verify.lua instead.
//-------------------------------------------------

int netplay_debug_info(uint8_t *out, int maxlen)
{
	running_machine *machine = current_machine();
	if (out == nullptr || maxlen <= 0)
		return 0;
	if (machine == nullptr)
		return std::snprintf(reinterpret_cast<char *>(out), size_t(maxlen), "no-machine");

	attotime const now = machine->scheduler().time();
	attotime const period = frame_period(*machine);
	return std::snprintf(reinterpret_cast<char *>(out), size_t(maxlen),
			"t=%d.%09lld period=%d.%09lld paused=%d evpend=%d next=%u",
			now.m_seconds, (long long)now.m_attoseconds,
			period.m_seconds, (long long)period.m_attoseconds,
			machine->paused() ? 1 : 0, machine->scheduled_event_pending() ? 1 : 0,
			s_next_frame);
}


int netplay_debug_state(uint8_t *out, int maxlen)
{
	running_machine *machine = current_machine();
	if (out == nullptr || maxlen <= 0 || machine == nullptr)
		return 0;
	std::string dump;
	machine->scheduler().debug_dump(dump);
	// Bound ioport fields' live state (T46): last/impulse/toggle drive switch
	// edges / impulses and are not in MAME's save buffer.
	char fb[192];
	for (ioport_field *f : s_bound)
	{
		ioport_field_live &l = f->live();
		std::snprintf(fb, sizeof(fb), "F b=%d p=%d type=%d dig=%d last=%d imp=%d tog=%d val=%u lock=%d joydir=%d\n",
				bit_for_field(*f), f->player(), int(f->type()), f->digital_value() ? 1 : 0,
				l.last ? 1 : 0, l.impulse, l.toggle ? 1 : 0, unsigned(l.value),
				l.lockout ? 1 : 0, int(l.joydir));
		dump.append(fb);
	}
	size_t const n = std::min(dump.size(), size_t(maxlen - 1));
	std::memcpy(out, dump.data(), n);
	out[n] = 0;
	return int(n);
}


int netplay_read_bytes(const char *cpu, const char *space, uint32_t addr, uint8_t *out, int len)
{
	running_machine *machine = current_machine();
	if (machine == nullptr || cpu == nullptr || space == nullptr || out == nullptr || len <= 0)
		return -1;

	device_t *device = machine->root_device().subdevice(cpu);
	if (device == nullptr)
		return -1;

	device_memory_interface *memory = dynamic_cast<device_memory_interface *>(device);
	if (memory == nullptr)
		return -1;

	int space_index;
	if (std::strcmp(space, "program") == 0)
		space_index = AS_PROGRAM;
	else if (std::strcmp(space, "io") == 0)
		space_index = AS_IO;
	else
		return -1;

	// has_space (not space) so a device without that space returns -1 instead
	// of asserting: device_memory_interface::space() returns a reference.
	if (!memory->has_space(space_index))
		return -1;
	address_space &as = memory->space(space_index);

	// get_read_ptr() returns a pointer to the *native element* (e.g. a u16 for a
	// 16-bit space), not to the byte: reading its first byte would always return
	// the low byte of the word and ignore the address's low bit. Select the byte
	// within the element exactly like MAME's own direct read (luaengine_mem.cpp
	// direct_mem_read / debugger express.cpp), so 8- and 16-bit spaces both read
	// the right lane without running a side-effecting handler.
	offs_t const lowmask = as.data_width() / 8 - 1;
	for (int i = 0; i < len; ++i)
	{
		offs_t const a = addr + i;
		uint8_t const *base = reinterpret_cast<uint8_t const *>(as.get_read_ptr(a & ~lowmask));
		if (base == nullptr)
			return -1;
		if (as.endianness() == ENDIANNESS_BIG)
			out[i] = base[BYTE8_XOR_BE(a) & lowmask];
		else
			out[i] = base[BYTE8_XOR_LE(a) & lowmask];
	}
	return len;
}
