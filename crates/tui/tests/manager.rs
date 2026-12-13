//! Integration tests for the claudio session manager, the core alone: they
//! need no addon (`--no-default-features` runs them too; ACCEPTANCE A4).
//!
//! Drives the real binary inside a PTY (via `portable-pty`), against an
//! isolated daemon and a fake `claude` script, so tests run offline with no
//! real API keys.
//!
//! The fake claude prints a unique per-spawn nonce then `exec cat`, which lets
//! tests verify session output and check that a restart produced a NEW nonce
//! (not the pre-restart one — fixing the main finding in review T1).
//!
//! All `wait_for` calls operate on the CURRENT rendered screen (via an
//! alacritty_terminal::Term VT model), never on accumulated raw bytes.
//! All timeouts panic; nothing logs-and-continues (review T2).
//!
//! Run with:
//!   cargo test --test manager -- --test-threads=1
//!   make test-manager
//!
//! For the gated real-claude scenario:
//!   CLAUDIO_E2E=1 cargo test --test manager -- --test-threads=1

mod common;

use std::time::{Duration, Instant};
use std::{fs, thread};

use common::{
    current_nonce, encode_cwd, extract_nonce, run_git, scopeguard, wizard_pick_dir,
    ClaudeProjectGuard, FakeSsh, ManagerHarness, Region, TuiProcess, ALT_C, ALT_COMMA, ALT_E,
    ALT_F, ALT_G, ALT_H, ALT_L, ALT_LEFT, ALT_N, ALT_Q, ALT_R, ALT_RIGHT, ALT_SHIFT_1, ALT_SHIFT_2,
    ALT_U, ALT_X, ALT_Z, BINARY, CTRL_U, DAEMON_WAIT, DOWN_ARROW, ENTER, ESC, LEFT_ARROW,
    RECONNECT_WAIT, RIGHT_ARROW, UP_ARROW, WAIT,
};
use portable_pty::CommandBuilder;

// ── Test 1: Fresh start ───────────────────────────────────────────────────────

/// 1. Fresh start: no sessions → wizard → session spawns → banner and tab label
///    visible in the current screen; quit exits cleanly.
#[test]
fn test_1_fresh_start_wizard_and_session() {
    let harness = ManagerHarness::new();
    let mut tui = harness.start_tui();

    // Wizard should open (no sessions); pick the first session directory.
    wizard_pick_dir(&mut tui, &harness.dirs[0]);

    // The directory basename should appear in the tab bar.
    let dir_name = harness.dirs[0].file_name().unwrap().to_str().unwrap();
    tui.wait_for(dir_name, Region::TabBar, WAIT);

    // Quit cleanly.
    tui.send_keys(ALT_Q);
    tui.wait_exit(WAIT);
}

// ── Test 2: Two sessions, switching ──────────────────────────────────────────

/// 2. Two sessions; Alt+←/→ switches between them.  After switching we verify
///    both tab labels are visible in the current tab bar.
#[test]
fn test_2_two_sessions_switching() {
    let harness = ManagerHarness::new();
    let mut tui = harness.start_tui();

    // First session.
    wizard_pick_dir(&mut tui, &harness.dirs[0]);

    // Second session via Alt+n → wizard.
    tui.send_keys(ALT_N);
    wizard_pick_dir(&mut tui, &harness.dirs[1]);

    // Both session dir names must appear in the tab bar.
    let n0 = harness.dirs[0].file_name().unwrap().to_str().unwrap();
    let n1 = harness.dirs[1].file_name().unwrap().to_str().unwrap();
    tui.wait_for(n0, Region::TabBar, WAIT);
    tui.wait_for(n1, Region::TabBar, WAIT);

    // Switch left (to first session).
    tui.send_keys(ALT_LEFT);
    tui.wait_for(n0, Region::TabBar, WAIT);

    // Switch right (back to second session).
    tui.send_keys(ALT_RIGHT);
    tui.wait_for(n1, Region::TabBar, WAIT);

    tui.quit(WAIT);
}

/// 2b. Alt+Shift+<digit> (kitty keyboard protocol encoding) jumps to that tab.
///     Each session is told apart by its per-spawn banner nonce in the pane.
#[test]
fn test_2b_alt_shift_digit_goes_to_session() {
    let harness = ManagerHarness::new();
    let mut tui = harness.start_tui();

    wizard_pick_dir(&mut tui, &harness.dirs[0]);
    let nonce1 = current_nonce(&tui);
    tui.send_keys(ALT_N);
    wizard_pick_dir(&mut tui, &harness.dirs[1]);
    tui.wait_until(
        |s| extract_nonce(&s.region_text(Region::Pane)).is_some_and(|n| n != nonce1),
        WAIT,
    );
    let nonce2 = current_nonce(&tui);

    // Alt+Shift+1 → first tab.
    tui.send_keys(ALT_SHIFT_1);
    tui.wait_until(
        |s| extract_nonce(&s.region_text(Region::Pane)).as_deref() == Some(nonce1.as_str()),
        WAIT,
    );
    // Alt+Shift+2 → second tab again.
    tui.send_keys(ALT_SHIFT_2);
    tui.wait_until(
        |s| extract_nonce(&s.region_text(Region::Pane)).as_deref() == Some(nonce2.as_str()),
        WAIT,
    );

    tui.quit(WAIT);
}

// ── Test 3: Rename ────────────────────────────────────────────────────────────

/// 3. Alt+r opens a rename modal; typing a new name and pressing Enter makes
///    the tab bar show the name, and state.json contains it.
#[test]
fn test_3_rename() {
    let harness = ManagerHarness::new();
    let mut tui = harness.start_tui();

    wizard_pick_dir(&mut tui, &harness.dirs[0]);

    // Alt+r opens the rename modal.
    tui.send_keys(ALT_R);
    // Ctrl+U clears the input field; wait for the modal to render before typing.
    tui.wait_for("Rename session", Region::Screen, WAIT);
    tui.send_keys(CTRL_U);
    tui.send_keys(b"my-renamed-session");
    tui.send_keys(ENTER);

    // Tab bar should now show the new name.
    tui.wait_for("my-renamed-session", Region::TabBar, WAIT);

    // state.json must persist the name.
    harness.wait_state(
        |v| {
            v.get("sessions")
                .and_then(|s| s.as_array())
                .map(|a| {
                    a.iter().any(|s| {
                        s.get("name").and_then(|n| n.as_str()) == Some("my-renamed-session")
                    })
                })
                .unwrap_or(false)
        },
        WAIT,
    );

    tui.quit(WAIT);
}

// ── Test 4: Quit and reattach ─────────────────────────────────────────────────

/// 4. Alt+q leaves the daemon running; restarting the TUI restores sessions
///    (banner visible from the screen snapshot).
#[test]
fn test_4_quit_and_reattach() {
    let harness = ManagerHarness::new();

    // First launch: create a session.
    {
        let mut tui = harness.start_tui();
        wizard_pick_dir(&mut tui, &harness.dirs[0]);
        tui.send_keys(ALT_Q);
        tui.wait_exit(WAIT);
    }

    // Daemon must still be alive.
    assert!(
        harness.daemon_pid().is_some(),
        "daemon should still be running after quit"
    );

    // Second launch: reattach; banner must come back from the screen snapshot.
    let tui2 = harness.start_tui();
    tui2.wait_for("FAKE_CLAUDE_BANNER", Region::Pane, DAEMON_WAIT);

    let dir_name = harness.dirs[0].file_name().unwrap().to_str().unwrap();
    tui2.wait_for(dir_name, Region::TabBar, WAIT);

    // TuiProcess::drop kills the child.
}

// ── Test 5: Daemon restart ────────────────────────────────────────────────────

/// 5. SIGTERM the daemon; the TUI reconnects and re-spawns dormant sessions.
///    The restart test requires the NEW nonce (not the pre-restart one), fixing
///    the vacuous match identified in review T1.
#[test]
fn test_5_daemon_restart() {
    let harness = ManagerHarness::new();
    let mut tui = harness.start_tui();

    wizard_pick_dir(&mut tui, &harness.dirs[0]);

    // Record the pre-restart nonce.
    let old_nonce = current_nonce(&tui);

    // Kill the daemon.
    harness.kill_daemon();

    // The TUI should reconnect and re-spawn the session.
    // We require the NEW nonce to appear (different from the old one).
    tui.wait_until(
        |screen| {
            let text = screen.region_text(Region::Pane);
            extract_nonce(&text).is_some_and(|n| n != old_nonce)
        },
        RECONNECT_WAIT,
    );

    tui.quit(WAIT);
}

/// 5b. A daemon left running by an older claudio is replaced, silently, when
///     a newer one starts and the sessions are idle: the session comes back
///     (a new process, reattached) and the host's CPU/memory chart shows.
///     The "older claudio" is a copy of this binary with a changed hash and
///     an older file time.
#[test]
fn test_5b_outdated_daemon_is_replaced() {
    let harness = ManagerHarness::new();
    let old_bin = harness.root.join("claudio-old");
    let mut bytes = fs::read(BINARY).unwrap();
    bytes.extend_from_slice(b"\0an older build");
    fs::write(&old_bin, bytes).unwrap();
    let old_file = fs::File::options().write(true).open(&old_bin).unwrap();
    let day_ago = std::time::SystemTime::now() - Duration::from_secs(86_400);
    old_file.set_modified(day_ago).unwrap();
    drop(old_file);
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&old_bin, fs::Permissions::from_mode(0o755)).unwrap();
    }

    // The older claudio starts its daemon, with one session, and quits.
    let mut cmd = CommandBuilder::new(&old_bin);
    harness.apply(&mut cmd);
    let mut old_tui = TuiProcess::spawn(cmd);
    old_tui.wait_for("Alt+h help", Region::StatusBar, DAEMON_WAIT);
    wizard_pick_dir(&mut old_tui, &harness.dirs[0]);
    let old_nonce = current_nonce(&old_tui);
    old_tui.send_keys(ALT_Q);
    old_tui.wait_exit(WAIT);
    let old_pid = harness.daemon_pid().expect("the old daemon runs");
    #[cfg(target_os = "linux")]
    assert_eq!(
        fs::read_link(format!("/proc/{old_pid}/exe")).unwrap(),
        old_bin
    );

    // This claudio replaces it, and the session is back.
    let tui = harness.start_tui();
    tui.wait_until(
        |screen| {
            let text = screen.region_text(Region::Pane);
            extract_nonce(&text).is_some_and(|n| n != old_nonce)
        },
        DAEMON_WAIT,
    );
    let dir_name = harness.dirs[0].file_name().unwrap().to_str().unwrap();
    tui.wait_for(dir_name, Region::TabBar, WAIT);
    let new_pid = harness.daemon_pid().unwrap();
    assert_ne!(new_pid, old_pid);
    #[cfg(target_os = "linux")]
    assert_eq!(
        fs::read_link(format!("/proc/{new_pid}/exe")).unwrap(),
        fs::canonicalize(BINARY).unwrap()
    );
    tui.wait_for("cpu", Region::StatusBar, DAEMON_WAIT);
    // No prompt, no notice about it.
    let screen = tui.screen_text(Region::StatusBar);
    assert!(!screen.contains("daemon"), "{screen}");
}

// ── Test 6: Close session ─────────────────────────────────────────────────────

/// 6. Alt+x + y removes the session from the tab bar and state.json.
#[test]
fn test_6_close_session() {
    let harness = ManagerHarness::new();
    let mut tui = harness.start_tui();

    wizard_pick_dir(&mut tui, &harness.dirs[0]);

    // Alt+x opens the close-confirm modal; 'y' confirms.
    tui.send_keys(ALT_X);
    tui.wait_for("Kill session", Region::Screen, WAIT);
    tui.send_keys(b"y");
    // Wait for the modal to dismiss before sending ESC to the wizard.
    tui.wait_until(|s| !s.contains("Kill session", Region::Screen), WAIT);

    // After closing the only session the wizard opens again; dismiss it.
    // Wait until the wizard is actually closed before quitting.
    tui.send_keys(ESC);
    tui.wait_until(|s| !s.contains("New session", Region::Screen), WAIT);

    wait_session_forgotten(&harness, &harness.dirs[0]);
    tui.quit(WAIT);
}

/// 6b. When claude exits cleanly (Ctrl+D twice, `/exit`) the tab closes on
///     its own, without the confirm modal. The fake claude is `cat`, which a
///     single ^D ends with status 0.
#[test]
fn test_6b_clean_exit_closes_session() {
    let harness = ManagerHarness::new();
    let mut tui = harness.start_tui();

    wizard_pick_dir(&mut tui, &harness.dirs[0]);
    tui.send_keys(b"\x04");

    // The only session is gone, so the wizard opens again.
    tui.wait_for("session ended", Region::Screen, WAIT);
    tui.wait_for("New session", Region::Screen, WAIT);
    tui.send_keys(ESC);
    tui.wait_until(|s| !s.contains("New session", Region::Screen), WAIT);

    wait_session_forgotten(&harness, &harness.dirs[0]);
    tui.quit(WAIT);
}

/// Wait until state.json no longer lists a session in `dir`.
fn wait_session_forgotten(harness: &ManagerHarness, dir: &std::path::Path) {
    let dir = dir.to_str().unwrap();
    harness.wait_state(
        |v| match v.get("sessions").and_then(|s| s.as_array()) {
            None => true, // empty/absent sessions section
            Some(a) => !a
                .iter()
                .any(|s| s.get("cwd").and_then(|c| c.as_str()) == Some(dir)),
        },
        WAIT,
    );
}

// ── Test 7: Input echo ────────────────────────────────────────────────────────

/// 7. Keystrokes reach the session PTY and are echoed back (fake claude runs
///    `exec cat` which echoes stdin).
#[test]
fn test_7_input_echo() {
    let harness = ManagerHarness::new();
    let mut tui = harness.start_tui();

    wizard_pick_dir(&mut tui, &harness.dirs[0]);

    // Type a unique phrase; `exec cat` echoes lines back.
    let phrase = "hello-from-claudio-test";
    tui.send_keys(phrase.as_bytes());
    tui.send_keys(ENTER);

    // The echo must appear in the rendered pane.
    tui.wait_for(phrase, Region::Pane, WAIT);

    tui.quit(WAIT);
}

// ── Copy on select ────────────────────────────────────────────────────────────

/// A mouse drag over the fake claude's banner (which takes no mouse) selects
/// and copies it: the status bar says how much. claudio enables SGR mouse
/// reporting, so the terminal sends `ESC [ < b ; x ; y M/m`, 1-based.
#[test]
fn test_7b_drag_copies_the_selection() {
    let harness = ManagerHarness::new();
    let mut tui = harness.start_tui();

    wizard_pick_dir(&mut tui, &harness.dirs[0]);
    tui.wait_for("FAKE_CLAUDE_BANNER", Region::Pane, WAIT);

    // The banner is the pane's first row: screen row 2 (1-based), below the
    // tab bar. Drag over its first 18 columns, "FAKE_CLAUDE_BANNER".
    tui.send_keys(b"\x1b[<0;1;2M");
    tui.send_keys(b"\x1b[<32;10;2M");
    tui.send_keys(b"\x1b[<32;18;2M");
    tui.send_keys(b"\x1b[<0;18;2m");
    tui.wait_for("copied 18 chars", Region::StatusBar, WAIT);

    tui.quit(WAIT);
}

// ── Overview ──────────────────────────────────────────────────────────────────

/// Overview popup (Alt+g) lists both sessions; ↑ navigates; Enter switches.
#[test]
fn test_overview_opens_lists_and_switches() {
    let harness = ManagerHarness::new();
    let mut tui = harness.start_tui();

    wizard_pick_dir(&mut tui, &harness.dirs[0]);

    tui.send_keys(ALT_N);
    wizard_pick_dir(&mut tui, &harness.dirs[1]);

    let dir1_name = harness.dirs[0].file_name().unwrap().to_str().unwrap();
    let dir2_name = harness.dirs[1].file_name().unwrap().to_str().unwrap();
    tui.wait_for(dir1_name, Region::TabBar, WAIT);
    tui.wait_for(dir2_name, Region::TabBar, WAIT);

    // Open overview.
    tui.send_keys(ALT_G);
    // Both session names should be in the overview popup.
    tui.wait_for(dir1_name, Region::Screen, WAIT);
    tui.wait_for(dir2_name, Region::Screen, WAIT);

    // Navigate up to select session 0, then Enter to switch.
    tui.send_keys(UP_ARROW);
    tui.send_keys(ENTER);

    // Overview closes; session 1 tab label should still be in the tab bar.
    tui.wait_for(dir1_name, Region::TabBar, WAIT);

    tui.quit(WAIT);
}

// ── Help ──────────────────────────────────────────────────────────────────────

/// Help popup (Alt+h) shows key bindings; Esc closes it.
#[test]
fn test_help_popup_opens_and_closes() {
    let harness = ManagerHarness::new();
    let mut tui = harness.start_tui();

    wizard_pick_dir(&mut tui, &harness.dirs[0]);

    tui.send_keys(ALT_H);
    // The popup should show a binding description.
    tui.wait_for("previous session", Region::Screen, WAIT);
    // Wizard-scoped bindings are listed too.
    tui.wait_for("Alt+.", Region::Screen, WAIT);
    tui.wait_for("hidden dirs", Region::Screen, WAIT);
    // The "any key closes" string appears in the popup title/footer.
    tui.wait_for("any key closes", Region::Screen, WAIT);

    // Close with Esc.  Wait until the popup's "any key closes" text is gone
    // before checking the status bar — the status bar may already contain
    // "Alt+q" while the popup is still rendered over it.
    tui.send_keys(ESC);
    tui.wait_until(|s| !s.contains("any key closes", Region::Screen), WAIT);

    // Status bar hints should be back.
    tui.wait_for("Alt+h", Region::StatusBar, WAIT);

    tui.quit(WAIT);
}

// ── Wizard: hidden directories ────────────────────────────────────────────────

/// The directory explorer hides dot-directories by default; Alt+. reveals them.
#[test]
fn test_wizard_hidden_dirs_toggle() {
    let harness = ManagerHarness::new();
    let browse = harness.root.join("browse");
    fs::create_dir_all(browse.join(".secret-dir")).expect("create hidden dir");
    fs::create_dir_all(browse.join("visible-dir")).expect("create visible dir");
    let mut tui = harness.start_tui();

    // Host step: "Explore local dirs…" (pre-selected). Then browse `browse/`
    // (a pasted path replaces the initial `~/`).
    tui.send_keys(ENTER);
    tui.wait_for("start here", Region::Screen, WAIT);
    tui.send_paste(&format!("{}/", browse.display()));

    // Listing arrived: the visible dir is shown, the hidden one is not, and the
    // state line says so.
    tui.wait_for("visible-dir", Region::Screen, WAIT);
    tui.wait_for("Alt+. hidden: off", Region::Screen, WAIT);
    assert!(
        !tui.screen_text(Region::Screen).contains(".secret-dir"),
        "hidden dir must not be listed by default"
    );

    // Alt+. (ESC .) reveals it.
    tui.send_keys(b"\x1b.");
    tui.wait_for(".secret-dir", Region::Screen, WAIT);
    tui.wait_for("Alt+. hidden: on", Region::Screen, WAIT);
    tui.wait_for("visible-dir", Region::Screen, WAIT);

    // Pressing it again hides it once more.
    tui.send_keys(b"\x1b.");
    tui.wait_until(|s| !s.contains(".secret-dir", Region::Screen), WAIT);
    tui.wait_for("Alt+. hidden: off", Region::Screen, WAIT);

    tui.quit(WAIT);
}

/// The Where step's Alt+f switches `[ssh] forward_agent` for the highlighted
/// remote host (its marker, its hint, `config.toml`), and the connected host
/// is reconnected with `-o ForwardAgent=yes`, its session kept running.
#[test]
fn test_wizard_alt_f_forwards_the_agent_and_reconnects_the_host() {
    let fake = FakeSsh::new();
    let harness = ManagerHarness::new();
    let path = fake.path();
    let mut tui = harness.start_tui_with(|cmd| cmd.env("PATH", &path));

    // A typed host ("connect to", below the search row), then a session in
    // one of its dirs.
    tui.send_paste("fakehost");
    tui.wait_for("connect to fakehost", Region::Screen, WAIT);
    tui.send_keys(DOWN_ARROW);
    tui.wait_for("Alt+f ssh agent for fakehost: off", Region::Screen, WAIT);
    tui.send_keys(ENTER);
    tui.wait_for("New session on fakehost", Region::Screen, DAEMON_WAIT);
    tui.send_paste(harness.dirs[0].to_str().unwrap());
    thread::sleep(Duration::from_millis(50));
    tui.send_keys(ENTER);
    tui.wait_for("FAKE_CLAUDE_BANNER", Region::Pane, DAEMON_WAIT);
    let nonce = current_nonce(&tui);
    let bridges = fake.bridges();
    assert_eq!(bridges.len(), 1, "{bridges:?}");
    assert!(!bridges[0].contains("ForwardAgent"), "{bridges:?}");

    // The host is a candidate now; Alt+f on its highlighted row.
    tui.send_keys(ALT_N);
    tui.wait_for("── REMOTE", Region::Screen, WAIT);
    tui.send_keys(b"fakeh");
    tui.wait_for("Alt+f ssh agent for fakehost: off", Region::Screen, WAIT);
    tui.send_keys(ALT_F);
    tui.wait_for("fakehost [agent]", Region::Screen, WAIT);
    tui.wait_for(
        "Alt+f ssh agent for fakehost: forward on connect",
        Region::Screen,
        WAIT,
    );
    let config = harness.config_home.join("claudio/config.toml");
    let deadline = Instant::now() + WAIT;
    while !fs::read_to_string(&config)
        .unwrap_or_default()
        .contains("[ssh]\nforward_agent = [\"fakehost\"]")
    {
        assert!(
            Instant::now() < deadline,
            "[ssh] forward_agent never written"
        );
        thread::sleep(Duration::from_millis(50));
    }

    // Reconnected with forwarding; the same session answers through it.
    let bridges = fake.wait_bridges(2, DAEMON_WAIT);
    assert!(bridges[1].contains("-o ForwardAgent=yes --"), "{bridges:?}");
    tui.send_keys(ESC);
    tui.wait_until(|s| !s.contains("── REMOTE", Region::Screen), WAIT);
    tui.wait_until(|s| !s.contains("⇄", Region::TabBar), DAEMON_WAIT);
    tui.send_keys(b"after-reconnect\r");
    tui.wait_for("after-reconnect", Region::Pane, WAIT);
    assert_eq!(current_nonce(&tui), nonce, "not respawned");
    tui.quit(WAIT);
}

// ── Wizard: directory browser ─────────────────────────────────────────────────

/// "Explore local dirs…" opens a browser at $HOME: → descends into a child,
/// and Enter on the "start here" row starts the session in the directory
/// that was navigated to (not just one of the listed seeds).
#[test]
fn test_wizard_browse_from_home_and_start_here() {
    let harness = ManagerHarness::new();
    let proj = harness.home.join("work").join("proj");
    fs::create_dir_all(&proj).expect("create nested dir under HOME");
    let mut tui = harness.start_tui();

    // Explore local dirs… → browser at `~/`, "start here" on top.
    tui.send_keys(ENTER);
    tui.wait_for("start here: ~", Region::Screen, WAIT);
    tui.wait_for("work", Region::Screen, WAIT);

    // Down to `work`, → opens it.
    tui.send_keys(DOWN_ARROW);
    tui.send_keys(RIGHT_ARROW);
    tui.wait_for("start here: ~/work", Region::Screen, WAIT);
    tui.wait_for("proj", Region::Screen, WAIT);

    // Down to `proj`, → opens it; "start here" is now the nested dir.
    tui.send_keys(DOWN_ARROW);
    tui.send_keys(RIGHT_ARROW);
    tui.wait_for("start here: ~/work/proj", Region::Screen, WAIT);

    // ← goes back up one level, → comes back down.
    tui.send_keys(LEFT_ARROW);
    tui.wait_for("start here: ~/work", Region::Screen, WAIT);
    tui.wait_until(
        |s| !s.contains("start here: ~/work/proj", Region::Screen),
        WAIT,
    );
    tui.send_keys(DOWN_ARROW);
    tui.send_keys(RIGHT_ARROW);
    tui.wait_for("start here: ~/work/proj", Region::Screen, WAIT);

    // Enter on "start here" (preselected after descending) starts the session.
    tui.send_keys(ENTER);
    tui.wait_for("FAKE_CLAUDE_BANNER", Region::Pane, WAIT);

    let want = proj.to_str().unwrap().to_owned();
    harness.wait_state(
        |v| {
            v.get("sessions")
                .and_then(|s| s.as_array())
                .map(|a| {
                    a.iter()
                        .any(|s| s.get("cwd").and_then(|c| c.as_str()) == Some(want.as_str()))
                })
                .unwrap_or(false)
        },
        WAIT,
    );

    tui.quit(WAIT);
}

/// A path under a regular file cannot be listed: the directory step says
/// why instead of showing an empty list (a mode-000 folder would not do: it
/// is listable when the suite runs as root).
#[test]
fn test_wizard_shows_a_listing_error() {
    let harness = ManagerHarness::new();
    fs::write(harness.home.join("afile"), b"").expect("write a file under HOME");
    let mut tui = harness.start_tui();
    tui.send_keys(ENTER);
    tui.wait_for("start here: ~", Region::Screen, WAIT);
    tui.send_keys(b"afile/x");
    tui.wait_for("cannot list ~/afile: Not a directory", Region::Screen, WAIT);
    tui.quit(WAIT);
}

// ── daemon CLI ────────────────────────────────────────────────────────────────

/// `claudio daemon status` reports "running" and a session count.
#[test]
fn test_daemon_status_cmd() {
    let harness = ManagerHarness::new();
    let mut tui = harness.start_tui();
    wizard_pick_dir(&mut tui, &harness.dirs[0]);

    let out = std::process::Command::new(BINARY)
        .arg("daemon")
        .arg("status")
        .env("XDG_RUNTIME_DIR", &harness.runtime_dir)
        .env("XDG_CONFIG_HOME", &harness.config_home)
        .env("HOME", &harness.home)
        .env("CLAUDIO_CLAUDE_PATH", &harness.fake_claude)
        .output()
        .expect("claudio daemon status failed to spawn");
    let stdout = String::from_utf8_lossy(&out.stdout);
    assert!(
        out.status.success(),
        "daemon status should exit 0\nstdout: {stdout}"
    );
    assert!(
        stdout.contains("running"),
        "should say 'running'\nstdout: {stdout}"
    );
    assert!(
        stdout.contains("sessions:"),
        "should show session count\nstdout: {stdout}"
    );

    tui.quit(WAIT);
}

/// `claudio daemon stop` terminates the daemon; `claudio daemon restart` brings
/// it back with a new PID.  The TUI reconnects and re-spawns with a NEW nonce.
#[test]
fn test_daemon_stop_and_restart_cmd() {
    let harness = ManagerHarness::new();
    let mut tui = harness.start_tui();
    wizard_pick_dir(&mut tui, &harness.dirs[0]);

    let pid_before = harness.daemon_pid().expect("daemon should have a pid");
    let old_nonce = current_nonce(&tui);

    // Stop the daemon.
    let stop_out = std::process::Command::new(BINARY)
        .args(["daemon", "stop"])
        .env("XDG_RUNTIME_DIR", &harness.runtime_dir)
        .env("XDG_CONFIG_HOME", &harness.config_home)
        .env("HOME", &harness.home)
        .env("CLAUDIO_CLAUDE_PATH", &harness.fake_claude)
        .output()
        .expect("claudio daemon stop failed to spawn");
    let stop_stdout = String::from_utf8_lossy(&stop_out.stdout);
    assert!(
        stop_out.status.success(),
        "daemon stop should exit 0\nstdout: {stop_stdout}"
    );
    assert!(
        stop_stdout.contains("dormant"),
        "should mention dormant sessions\nstdout: {stop_stdout}"
    );

    // Restart.
    let restart_out = std::process::Command::new(BINARY)
        .args(["daemon", "restart"])
        .env("XDG_RUNTIME_DIR", &harness.runtime_dir)
        .env("XDG_CONFIG_HOME", &harness.config_home)
        .env("HOME", &harness.home)
        .env("CLAUDIO_CLAUDE_PATH", &harness.fake_claude)
        .env("ANTHROPIC_API_KEY", "test-key")
        .output()
        .expect("claudio daemon restart failed to spawn");
    let restart_stdout = String::from_utf8_lossy(&restart_out.stdout);
    assert!(
        restart_out.status.success(),
        "daemon restart should exit 0\nstdout: {restart_stdout}"
    );

    // New daemon should have a new PID.
    // Allow a moment for the new lock file to be written.
    let new_pid = {
        let dl = Instant::now() + Duration::from_secs(5);
        loop {
            if let Some(p) = harness.daemon_pid() {
                if p != pid_before {
                    break Some(p);
                }
            }
            assert!(Instant::now() < dl, "new daemon PID not seen after restart");
            thread::sleep(Duration::from_millis(100));
        }
    };
    assert!(
        new_pid.is_some(),
        "daemon should have a new pid after restart"
    );

    // The TUI must reconnect and re-spawn with a NEW nonce.
    tui.wait_until(
        |screen| {
            let text = screen.region_text(Region::Pane);
            extract_nonce(&text).is_some_and(|n| n != old_nonce)
        },
        RECONNECT_WAIT,
    );

    tui.quit(WAIT);
}

// ── SSH TUI test ──────────────────────────────────────────────────────────────

/// Gated by `CLAUDIO_SSH_TEST_HOST`. Drives the full wizard against a real SSH
/// host, verifies the tab label contains @host, and verifies `hosts.json` lists
/// the host first.  Kills the session before quitting so nothing persists on the remote host.
///
/// The remote host must have `claude` installed and SSH key auth (BatchMode).
#[test]
fn test_ssh_remote_session() {
    let host = match std::env::var("CLAUDIO_SSH_TEST_HOST") {
        Ok(h) if !h.is_empty() => h,
        _ => {
            println!("SKIP test_ssh_remote_session: set CLAUDIO_SSH_TEST_HOST to run");
            return;
        }
    };

    // Isolate claudio state; keep real HOME so SSH keys are available.
    let root = {
        use std::collections::hash_map::DefaultHasher;
        use std::hash::{Hash, Hasher};
        let mut h = DefaultHasher::new();
        std::time::SystemTime::now()
            .elapsed()
            .unwrap_or_default()
            .subsec_nanos()
            .hash(&mut h);
        std::env::temp_dir().join(format!("cl-ssh-{:08x}", h.finish() as u32))
    };
    let runtime_dir = root.join("run");
    let config_home = root.join("cfg");
    let hosts_json = config_home.join("claudio").join("hosts.json");
    for p in [&runtime_dir, &config_home] {
        fs::create_dir_all(p).expect("create test dir");
    }
    common::write_test_config(&config_home);

    // ── Create a unique remote temp directory ────────────────────────────────
    // mktemp -d gives us an isolated dir so we never touch anything else in /tmp.
    let remote_tmp = std::process::Command::new("ssh")
        .args([
            "-o",
            "BatchMode=yes",
            "-o",
            "ConnectTimeout=30",
            &host,
            "mktemp -d /tmp/cl-ssh-XXXXXX",
        ])
        .output()
        .expect("ssh mktemp -d failed");
    assert!(
        remote_tmp.status.success(),
        "ssh mktemp -d failed on {host}: {}",
        String::from_utf8_lossy(&remote_tmp.stderr)
    );
    let remote_dir = String::from_utf8(remote_tmp.stdout)
        .expect("mktemp output is not UTF-8")
        .trim()
        .to_owned();
    assert!(
        remote_dir.starts_with("/tmp/cl-ssh-"),
        "unexpected mktemp output: {remote_dir:?}"
    );
    // The encoded project-dir name: Claude replaces non-alphanumeric chars with '-'.
    // e.g. /tmp/cl-ssh-abc123 → -tmp-cl-ssh-abc123
    let encoded_project = remote_dir
        .chars()
        .map(|c| if c.is_alphanumeric() { c } else { '-' })
        .collect::<String>();

    // Cleanup guard.
    let runtime_dir_g = runtime_dir.clone();
    let cleanup_root = root.clone();
    let host_g = host.clone();
    let remote_dir_g = remote_dir.clone();
    let encoded_g = encoded_project.clone();
    let _guard = scopeguard(move || {
        let lock = runtime_dir_g.join("claudio").join("daemon-v1.lock");
        if let Some(pid) = fs::read_to_string(&lock)
            .ok()
            .and_then(|s| s.trim().parse::<u32>().ok())
        {
            unsafe { libc::kill(pid as libc::pid_t, libc::SIGTERM) };
        }
        let _ = fs::remove_dir_all(&cleanup_root);
        // Remove ONLY the unique remote dir and its encoded project entry.
        // $HOME expands on the remote; single-quote the literal paths.
        let cleanup_cmd = format!(
            r#"rm -rf "$HOME/.claude/projects/{encoded_g}" {remote_dir_g_q}"#,
            encoded_g = encoded_g,
            remote_dir_g_q = shell_quote_ssh(&remote_dir_g),
        );
        let _ = std::process::Command::new("ssh")
            .args([
                "-o",
                "BatchMode=yes",
                "-o",
                "ConnectTimeout=10",
                &host_g,
                &cleanup_cmd,
            ])
            .status();
    });

    let mut cmd = CommandBuilder::new(BINARY);
    cmd.env("XDG_RUNTIME_DIR", &runtime_dir);
    cmd.env("XDG_CONFIG_HOME", &config_home);
    // Keep real HOME for SSH keys and known_hosts.
    cmd.env("TERM", "xterm-256color");
    cmd.env_remove("COLORTERM");
    // Never check for updates during the SSH test.
    cmd.env("CLAUDIO_NO_UPDATE_CHECK", "1");
    // Clear any inherited CLAUDIO_* vars.
    for (k, _) in std::env::vars() {
        if k.starts_with("CLAUDIO_") {
            cmd.env_remove(&k);
        }
    }

    let mut tui = TuiProcess::spawn(cmd);

    // ── 1. Wait for TUI to start. ────────────────────────────────────────────
    tui.wait_for("Alt+h help", Region::StatusBar, Duration::from_secs(30));

    // ── 2. Host step: type the hostname and press Enter. ─────────────────────
    tui.send_keys(host.as_bytes());
    tui.send_keys(ENTER);

    // Bootstrap may upload the binary first; a debug build is ~150 MB, so give
    // the first run after a rebuild plenty of time.
    let dir_step = format!("on {host}");
    tui.wait_for(&dir_step, Region::Screen, Duration::from_secs(300));

    // ── 3. Directory step: paste the unique remote dir and confirm. ──────────
    tui.send_paste(&remote_dir);
    tui.send_keys(ENTER);

    // ── 4. Resume step or auto-spawn. ────────────────────────────────────────
    // If /tmp has no claude sessions it auto-spawns (tab appears directly).
    // If /tmp has existing sessions a resume picker appears; pressing Enter
    // selects "+ New session" (always the first item).
    //
    // Wait up to 120 s for the newly spawned session to become active.
    // Handles:
    //  - claude's trust dialog (press Down then Enter to pick "Yes, I trust")
    //  - the wizard's resume/new picker (press Enter)
    //  - pre-existing @host tabs (don't break until the new session is ready)
    let at_host = format!("@{host}");
    let deadline_spawn = Instant::now() + Duration::from_secs(120);
    let mut trust_pressed = false;
    loop {
        let screen = tui.screen_text(Region::Screen);
        let wizard_visible = screen.contains("New session") || screen.contains("Resume");
        // ① Wizard session picker: always handle first so Down/Enter go to the
        //    wizard, not to the session's trust dialog behind it.
        if wizard_visible {
            tui.send_keys(ENTER);
            thread::sleep(Duration::from_millis(500)); // wait for wizard to close
            continue;
        }
        // ② Claude trust dialog (only once wizard is gone).
        //    Default cursor is "❯ No, exit"; Down moves to "Yes, I trust".
        if !trust_pressed && screen.contains("Yes, I trust this folder") {
            tui.send_keys(DOWN_ARROW);
            thread::sleep(Duration::from_millis(300));
            tui.send_keys(ENTER);
            trust_pressed = true;
            thread::sleep(Duration::from_millis(1000)); // wait for dialog to dismiss
            continue;
        }
        // ③ Session is ready: @host in tab bar, no longer starting, no trust dialog.
        if screen.contains(&at_host)
            && !screen.contains("starting")
            && !screen.contains("Yes, I trust")
        {
            break;
        }
        assert!(
            Instant::now() < deadline_spawn,
            "timeout waiting for remote session to start;\nscreen:\n{}",
            screen
        );
        thread::sleep(Duration::from_millis(200));
    }

    // ── 5. Wait for tab to show @host and assert the dir step showed host. ───
    // The wait_for("on {host}") in step 2 already asserted the dir step title.
    tui.wait_for(&at_host, Region::TabBar, Duration::from_secs(90));

    // ── 6. Assert hosts.json lists the host first. ───────────────────────────
    let hosts_ok = {
        let dl = Instant::now() + Duration::from_secs(5);
        let mut ok = false;
        while Instant::now() < dl {
            if let Ok(content) = fs::read_to_string(&hosts_json) {
                if let Ok(v) = serde_json::from_str::<serde_json::Value>(&content) {
                    let first = v["hosts"]
                        .as_array()
                        .and_then(|a| a.first())
                        .and_then(|h| h.as_str());
                    if first == Some(host.as_str()) {
                        ok = true;
                        break;
                    }
                }
            }
            thread::sleep(Duration::from_millis(100));
        }
        ok
    };
    assert!(hosts_ok, "hosts.json should list {host} first");

    // ── 7. Kill the session so nothing persists remotely. ────────────────────
    tui.send_keys(ALT_X);
    // Wait for the close-confirm modal.
    tui.wait_for("Kill session", Region::Screen, WAIT);
    tui.send_keys(b"y");
    // The remote Kill may take time over SSH — use a generous timeout.
    tui.wait_until(
        |s| !s.contains("Kill session", Region::Screen),
        RECONNECT_WAIT,
    );

    // ── 8. Quit cleanly. ─────────────────────────────────────────────────────
    // ALT_Q is a global quit key — it works even if the wizard re-opened after
    // the last session was closed.  The SSH cleanup (bridge shutdown) may take
    // up to 30 s on slow links, so give a generous timeout.
    tui.send_keys(ALT_Q);
    tui.wait_exit(Duration::from_secs(30));
}

// ── Real-claude gate ───────────────────────────────────────────────────────────

/// Gated by `CLAUDIO_E2E=1`.  Sends a prompt whose expected answer does NOT
/// appear in the prompt text (`4242 + 1 = 4243`), so matching `4243` in the
/// pane proves the answer is from claude, not the echoed prompt.
#[test]
fn test_e2e_real_claude() {
    if std::env::var("CLAUDIO_E2E").as_deref() != Ok("1") {
        return;
    }

    let root = {
        use std::collections::hash_map::DefaultHasher;
        use std::hash::{Hash, Hasher};
        let mut h = DefaultHasher::new();
        std::time::SystemTime::now()
            .elapsed()
            .unwrap_or_default()
            .subsec_nanos()
            .hash(&mut h);
        std::env::temp_dir().join(format!("cl-e2e-{:08x}", h.finish() as u32))
    };
    let runtime_dir = root.join("run");
    let config_home = root.join("cfg");
    let session_dir = root.join("sess");
    for p in [&runtime_dir, &config_home, &session_dir] {
        fs::create_dir_all(p).unwrap();
    }
    common::write_test_config(&config_home);

    let runtime_dir_g = runtime_dir.clone();
    let cleanup_root = root.clone();
    let session_dir_g = session_dir.clone();
    let _guard = scopeguard(move || {
        let lock = runtime_dir_g.join("claudio").join("daemon-v1.lock");
        if let Some(pid) = fs::read_to_string(&lock)
            .ok()
            .and_then(|s| s.trim().parse::<u32>().ok())
        {
            unsafe { libc::kill(pid as libc::pid_t, libc::SIGTERM) };
        }
        let _ = fs::remove_dir_all(&cleanup_root);
    });
    // Remove the project dir that claude creates in ~/.claude/projects/<encoded-sess>/.
    let _project_guard = ClaudeProjectGuard::new(&session_dir);

    let mut cmd = CommandBuilder::new(BINARY);
    // Isolate claudio state; keep real HOME so claude finds ~/.claude.
    cmd.env("XDG_RUNTIME_DIR", &runtime_dir);
    cmd.env("XDG_CONFIG_HOME", &config_home);
    cmd.env("ANTHROPIC_MODEL", "claude-haiku-4-5");
    cmd.env("TERM", "xterm-256color");
    cmd.env_remove("COLORTERM");
    // Clear CLAUDIO_* but keep real HOME for credentials.
    for (k, _) in std::env::vars() {
        if k.starts_with("CLAUDIO_") {
            cmd.env_remove(&k);
        }
    }

    let mut tui = TuiProcess::spawn(cmd);

    // ── 1. Wait for TUI to start. ────────────────────────────────────────────
    tui.wait_for("Alt+h help", Region::StatusBar, Duration::from_secs(30));

    // ── 2. Wizard: local host, then session directory. ───────────────────────
    tui.send_keys(ENTER);
    thread::sleep(Duration::from_millis(80));
    tui.send_paste(session_dir.to_str().unwrap());
    tui.send_keys(ENTER);

    // ── 3. Wait for claude to be ready (handle trust dialog). ────────────────
    // Use the same dual-signal readiness check as test_proxy_real_claude:
    // wait for claude's input prompt (❯) in the pane AND the SessionStart
    // hook's `?` needs-input glyph in the tab bar, so no keys are lost.
    let ready_dl = Instant::now() + Duration::from_secs(90);
    let mut trust_pressed = false;
    loop {
        let screen = tui.screen_text(Region::Pane);
        if !trust_pressed && screen.contains("Do you trust") {
            tui.send_keys(ENTER);
            trust_pressed = true;
            continue;
        }
        let tabs = tui.screen_text(Region::TabBar);
        if screen.contains("❯") && tabs.contains('?') {
            break;
        }
        assert!(
            Instant::now() < ready_dl,
            "timeout waiting for claude to be ready; pane:\n{screen}\ntabs:\n{tabs}"
        );
        thread::sleep(Duration::from_millis(200));
    }
    thread::sleep(Duration::from_millis(500));
    let _ = session_dir_g; // keep alive until readiness check

    // ── 4. Send prompt: the expected answer (4243) is NOT in the prompt. ─────
    tui.send_paste("Reply with only the number 4242 plus 1");
    tui.send_keys(ENTER);

    // ── 5. Assert the answer 4243 appears in the pane (not in the prompt). ───
    tui.wait_for("4243", Region::Pane, Duration::from_secs(90));

    // ── 6. Session should return to idle (✓ glyph). ──────────────────────────
    tui.wait_for("✓", Region::Screen, Duration::from_secs(30));

    // ── 7. Quit cleanly. ──────────────────────────────────────────────────────
    tui.quit(WAIT);
}

/// Watch the daemon at `socket` from a connection of its own until a
/// session's notice containing `needle` is followed by that session going
/// `working` (a `UserPromptSubmit`): true if it is, false once `timeout`
/// passes without it.
fn notice_then_working(
    socket: std::path::PathBuf,
    needle: &'static str,
    timeout: Duration,
) -> thread::JoinHandle<bool> {
    use std::io::{Read, Write};
    thread::spawn(move || {
        let Ok(mut s) = std::os::unix::net::UnixStream::connect(&socket) else {
            return false;
        };
        let _ = s.set_read_timeout(Some(timeout));
        let hello = serde_json::json!({"op": "hello", "claudio_version": "0.0.0-test", "proto": claudio_core::version::PROTO});
        let body = serde_json::to_vec(&hello).unwrap();
        let len = u32::try_from(body.len() + 1).unwrap().to_be_bytes();
        if s.write_all(&len)
            .and_then(|()| s.write_all(b"J"))
            .and_then(|()| s.write_all(&body))
            .is_err()
        {
            return false;
        }
        let deadline = Instant::now() + timeout;
        let mut noticed = None;
        while Instant::now() < deadline {
            let mut len = [0u8; 4];
            if s.read_exact(&mut len).is_err() {
                return false;
            }
            let len = u32::from_be_bytes(len) as usize;
            let mut frame = vec![0u8; len.min(1 << 20)];
            if len > 1 << 20 || s.read_exact(&mut frame).is_err() {
                return false;
            }
            let Some((b'J', json)) = frame.split_first() else {
                continue;
            };
            let Ok(v) = serde_json::from_slice::<serde_json::Value>(json) else {
                continue;
            };
            let event = &v["event"];
            match event["kind"].as_str() {
                Some("notice") if event["text"].as_str().is_some_and(|t| t.contains(needle)) => {
                    noticed = Some(v["id"].clone());
                }
                Some("state")
                    if event["state"] == "working" && noticed.as_ref() == Some(&v["id"]) =>
                {
                    return true;
                }
                _ => {}
            }
        }
        false
    })
}

/// AC6, gated by `CLAUDIO_E2E=1` (it costs two short turns of a real
/// claude). The daemon's own type-dwell-Enter path delivers a prompt that
/// starts a turn: with the debug-only `CLAUDIO_TEST_LIMIT_SWITCH=1`, the
/// session's first `Stop` counts as a usage limit that "switched", so the
/// daemon types `continue` and Enter into the real claude; its
/// `UserPromptSubmit` (the session going `working`) follows the notice.
#[test]
fn test_e2e_usage_limit_continue_starts_a_turn() {
    if std::env::var("CLAUDIO_E2E").as_deref() != Ok("1") {
        eprintln!("skipped: set CLAUDIO_E2E=1 (needs an authenticated claude; costs tokens)");
        return;
    }
    let root = std::env::temp_dir().join(format!("cl-e2e-limit-{}", std::process::id()));
    let runtime_dir = root.join("run");
    let config_home = root.join("cfg");
    let session_dir = root.join("sess");
    for p in [&runtime_dir, &config_home, &session_dir] {
        fs::create_dir_all(p).unwrap();
    }
    common::write_test_config(&config_home);
    let (lock, cleanup_root) = (
        runtime_dir.join(format!(
            "claudio/daemon-v{}.lock",
            claudio_core::version::PROTO
        )),
        root.clone(),
    );
    let _guard = scopeguard(move || {
        if let Some(pid) = fs::read_to_string(&lock)
            .ok()
            .and_then(|s| s.trim().parse::<i32>().ok())
        {
            // SAFETY: kill(2) has no memory-safety preconditions.
            unsafe { libc::kill(pid, libc::SIGTERM) };
        }
        let _ = fs::remove_dir_all(&cleanup_root);
    });
    let _project_guard = ClaudeProjectGuard::new(&session_dir);

    let mut cmd = CommandBuilder::new(BINARY);
    // Isolated claudio state; the real HOME, where claude keeps its login.
    for (k, _) in std::env::vars() {
        if k.starts_with("CLAUDIO_") {
            cmd.env_remove(&k);
        }
    }
    cmd.env("XDG_RUNTIME_DIR", &runtime_dir);
    cmd.env("XDG_CONFIG_HOME", &config_home);
    cmd.env("ANTHROPIC_MODEL", "claude-haiku-4-5");
    cmd.env("TERM", "xterm-256color");
    cmd.env_remove("COLORTERM");
    cmd.env("CLAUDIO_TEST_LIMIT_SWITCH", "1");
    let mut tui = TuiProcess::spawn(cmd);
    tui.wait_for("Alt+h help", Region::StatusBar, Duration::from_secs(30));
    tui.send_keys(ENTER);
    thread::sleep(Duration::from_millis(80));
    tui.send_paste(session_dir.to_str().unwrap());
    tui.send_keys(ENTER);
    // claude is ready: its prompt in the pane and the SessionStart's `?`.
    let ready = Instant::now() + Duration::from_secs(90);
    let mut trusted = false;
    loop {
        let pane = tui.screen_text(Region::Pane);
        if !trusted && pane.contains("Do you trust") {
            tui.send_keys(ENTER);
            trusted = true;
            continue;
        }
        if pane.contains("❯") && tui.screen_text(Region::TabBar).contains('?') {
            break;
        }
        assert!(Instant::now() < ready, "claude never got ready:\n{pane}");
        thread::sleep(Duration::from_millis(200));
    }
    thread::sleep(Duration::from_millis(500));

    let socket = runtime_dir.join(format!(
        "claudio/daemon-v{}.sock",
        claudio_core::version::PROTO
    ));
    let needle = "usage limit: switched test → test, continuing (1/3)";
    let watch = notice_then_working(socket, needle, Duration::from_secs(120));
    tui.send_paste("Reply with only the word ok");
    tui.send_keys(ENTER);
    tui.wait_for(needle, Region::StatusBar, Duration::from_secs(90));
    assert!(
        watch.join().unwrap(),
        "no turn started after the daemon typed continue"
    );
    tui.quit(WAIT);
}

// ── Soak test ─────────────────────────────────────────────────────────────────

/// Soak test: stay idle for 75 s (longer than the 45 s liveness deadline) then
/// verify the session is still attached and input still echoes.
///
/// Gated by `CLAUDIO_SOAK=1` because it takes 75 real seconds.
#[test]
fn test_soak_connection_stays_alive() {
    if std::env::var("CLAUDIO_SOAK").as_deref() != Ok("1") {
        return; // skip unless explicitly requested
    }

    let harness = ManagerHarness::new();
    let mut tui = harness.start_tui();

    // Create a session backed by the fake claude (exec cat).
    wizard_pick_dir(&mut tui, &harness.dirs[0]);

    // Verify the session is up.
    tui.wait_for("FAKE_CLAUDE_BANNER", Region::Pane, WAIT);

    // Stay idle for 75 s — longer than LIVENESS_DEADLINE (45 s).
    // The heartbeat must keep the connection alive during this time.
    thread::sleep(Duration::from_secs(75));

    // Verify no reconnecting or disconnected notice.
    let status = tui.screen_text(Region::StatusBar);
    assert!(
        !status.contains("reconnect") && !status.contains("disconnected"),
        "status bar should not show reconnect/disconnected after 75 s: {status:?}"
    );

    // Session should still be attached (not showing a reconnecting spinner).
    let pane = tui.screen_text(Region::Pane);
    assert!(
        !pane.contains("reconnecting") && !pane.contains("Connecting"),
        "pane should not show reconnecting after 75 s: {pane:?}"
    );

    // Input must still echo — the connection is alive.
    let echo_phrase = "soak-echo-ok";
    tui.send_keys(echo_phrase.as_bytes());
    tui.send_keys(ENTER);
    tui.wait_for(echo_phrase, Region::Pane, WAIT);

    tui.quit(WAIT);
}

// ── Additional status bar and tab tests ──────────────────────────────────────

/// Status bar shows cpu sparkline and mem usage for a running local session.
///
/// Linux only: `crates/core/src/daemon/stats.rs` samples CPU and memory from
/// /proc and returns zeros elsewhere (macOS has no sampler yet), so there is
/// nothing for the status bar to show on other platforms. Drop the gate when
/// stats.rs gains a macOS sampler.
#[cfg(target_os = "linux")]
#[test]
fn test_status_bar_machine_stats() {
    let harness = ManagerHarness::new();
    let mut tui = harness.start_tui();
    wizard_pick_dir(&mut tui, &harness.dirs[0]);
    // Wait up to 6s for the cpu sparkline and mem to appear in the status bar.
    tui.wait_for("cpu", Region::StatusBar, Duration::from_secs(6));
    tui.wait_for("mem", Region::StatusBar, Duration::from_secs(6));
    tui.quit(WAIT);
}

/// Tab label for a fake-claude session is the cwd basename, not "Claude Code".
#[test]
fn test_tab_label_is_basename() {
    let harness = ManagerHarness::new();
    let mut tui = harness.start_tui();
    wizard_pick_dir(&mut tui, &harness.dirs[0]);
    let dir_name = harness.dirs[0].file_name().unwrap().to_str().unwrap();
    tui.wait_for(dir_name, Region::TabBar, WAIT);
    // Verify "Claude Code" does NOT appear in the tab bar.
    let tab_text = tui.screen_text(Region::TabBar);
    assert!(
        !tab_text.contains("Claude Code"),
        "tab should not say 'Claude Code', got: {tab_text:?}"
    );
    tui.quit(WAIT);
}

// ── Terminal tabs ─────────────────────────────────────────────────────────────

/// Alt+c opens a `$ term@local` tab right after the active one (not at the
/// end), and a real shell runs in it.
#[test]
fn test_terminal_tab_opens_next_to_active_and_runs_commands() {
    let harness = ManagerHarness::new();
    let mut tui = harness.start_tui();

    wizard_pick_dir(&mut tui, &harness.dirs[0]);
    tui.send_keys(ALT_N);
    wizard_pick_dir(&mut tui, &harness.dirs[1]);
    let n0 = harness.dirs[0].file_name().unwrap().to_str().unwrap();
    let n1 = harness.dirs[1].file_name().unwrap().to_str().unwrap();
    tui.wait_for(n1, Region::TabBar, WAIT);

    // Back to the first tab, so "next to the active tab" differs from "last".
    tui.send_keys(ALT_LEFT);
    tui.send_keys(ALT_C);
    tui.wait_for("$ term@local", Region::TabBar, WAIT);
    let tabs = tui.screen_text(Region::TabBar);
    let at = |s: &str| {
        tabs.find(s)
            .unwrap_or_else(|| panic!("{s:?} not in {tabs:?}"))
    };
    assert!(
        at(n0) < at("term@local") && at("term@local") < at(n1),
        "terminal must sit between the two sessions: {tabs:?}"
    );

    // A terminal's status line is minimal: no state, model or proxy.
    tui.wait_for("$ terminal", Region::StatusBar, WAIT);
    let status = tui.screen_text(Region::StatusBar);
    assert!(
        !status.contains("direct") && !status.contains("idle"),
        "{status:?}"
    );

    // The shell is live. 6*7 only appears in the output, never in the typed line.
    tui.wait_for("$", Region::Pane, WAIT);
    tui.send_keys(b"echo hi-from-term-$((6*7))\r");
    tui.wait_for("hi-from-term-42", Region::Pane, WAIT);

    // Alt+x confirms like for claude, then the tab is gone.
    tui.send_keys(ALT_X);
    tui.wait_for("Kill session", Region::Screen, WAIT);
    tui.send_keys(b"y");
    tui.wait_until(|s| !s.contains("term@local", Region::TabBar), WAIT);

    tui.quit(WAIT);
}

/// A terminal survives a daemon restart as a *shell* (fresh process, same
/// tab), and claude is never launched for it.
#[test]
fn test_terminal_survives_daemon_restart_as_a_shell() {
    let harness = ManagerHarness::new();
    let claude_ran = harness.root.join("claude-ran");
    harness.write_marker_fake_claude(&claude_ran);
    let mut tui = harness.start_tui();

    // No claude session: dismiss the wizard, then Alt+c opens a terminal in $HOME.
    tui.wait_for("New session", Region::Screen, WAIT);
    tui.send_keys(ESC);
    tui.wait_until(|s| !s.contains("New session", Region::Screen), WAIT);
    tui.send_keys(ALT_C);
    tui.wait_for("$ term@local", Region::TabBar, WAIT);
    tui.wait_for("$", Region::Pane, WAIT);
    tui.send_keys(b"echo before-$((6*7))\r");
    tui.wait_for("before-42", Region::Pane, WAIT);

    harness.kill_daemon();

    // The new daemon respawns it: the old screen is gone, a new shell prompts.
    tui.wait_until(|s| !s.contains("before-42", Region::Pane), RECONNECT_WAIT);
    tui.wait_for("$", Region::Pane, RECONNECT_WAIT);
    tui.send_keys(b"echo after-$((8*8))\r");
    tui.wait_for("after-64", Region::Pane, WAIT);
    tui.wait_for("$ term@local", Region::TabBar, WAIT);

    assert!(!claude_ran.exists(), "claude must never run for a terminal");
    tui.quit(WAIT);
}

// ── Git viewer ────────────────────────────────────────────────────────────────

/// Alt+l lists the session directory's commits; Enter opens one, Enter on a
/// file shows its colored patch, and Esc steps back out, one page at a time.
#[test]
fn test_git_viewer_log_commit_and_diff() {
    let harness = ManagerHarness::new();
    let repo = &harness.dirs[0];
    run_git(repo, &["init", "-q", "-b", "main"]);
    fs::write(repo.join("a.txt"), "first line\n").unwrap();
    run_git(repo, &["add", "-A"]);
    run_git(repo, &["commit", "-q", "-m", "first commit"]);
    fs::write(repo.join("a.txt"), "first line\nhello world line\n").unwrap();
    run_git(repo, &["add", "-A"]);
    run_git(
        repo,
        &[
            "commit",
            "-q",
            "-m",
            "second change",
            "-m",
            "Body of the second.",
        ],
    );

    let mut tui = harness.start_tui();
    wizard_pick_dir(&mut tui, repo);

    // The log: both commits, the branch in the header.
    tui.send_keys(ALT_L);
    tui.wait_for("second change", Region::Pane, WAIT);
    tui.wait_for("first commit", Region::Pane, WAIT);
    tui.wait_for("⎇ main", Region::Pane, WAIT);
    tui.wait_for("HEAD → main", Region::Pane, WAIT);

    // Enter opens the selected (newest) commit: header, message and files.
    tui.send_keys(ENTER);
    tui.wait_for("Author: Tess", Region::Pane, WAIT);
    tui.wait_for("Body of the second.", Region::Pane, WAIT);
    tui.wait_for("a.txt", Region::Pane, WAIT);
    tui.wait_for("1 files changed", Region::Pane, WAIT);

    // Enter on the file shows its patch with colored line kinds.
    tui.send_keys(ENTER);
    tui.wait_for("+hello world line", Region::Pane, WAIT);
    tui.wait_for("diff --git", Region::Pane, WAIT);
    // ANSI palette indexes: 2 = green, 6 = cyan.
    tui.wait_until(
        |s| matches!(s.fg_of("+hello world line"), Some(c) if format!("{c:?}") == "Indexed(2)"),
        WAIT,
    );
    tui.wait_until(
        |s| matches!(s.fg_of("@@ -1"), Some(c) if format!("{c:?}") == "Indexed(6)"),
        WAIT,
    );

    // Esc: back to the commit, back to the log, then the view closes.
    tui.send_keys(ESC);
    tui.wait_for("Author: Tess", Region::Pane, WAIT);
    tui.send_keys(ESC);
    tui.wait_for("Enter open", Region::Pane, WAIT);
    tui.wait_for("first commit", Region::Pane, WAIT);
    tui.send_keys(ESC);
    tui.wait_until(|s| !s.contains("Enter open", Region::Pane), WAIT);
    tui.wait_for("FAKE_CLAUDE_BANNER", Region::Pane, WAIT);
    tui.quit(WAIT);
}

/// A directory that is not a repository shows git's error inside the view,
/// and a manager key (Alt+q) still works from there.
#[test]
fn test_git_viewer_not_a_repo_shows_the_error() {
    let harness = ManagerHarness::new();
    let mut tui = harness.start_tui();
    wizard_pick_dir(&mut tui, &harness.dirs[1]);

    tui.send_keys(ALT_L);
    tui.wait_for("not a git repository", Region::Pane, WAIT);
    tui.wait_for("r retry", Region::Pane, WAIT);
    tui.send_keys(ALT_Q);
    tui.wait_exit(WAIT);
}

// ── Reset (Alt+e) ─────────────────────────────────────────────────────────────

/// Alt+e then `n` restarts claude in the same tab (a new banner nonce shows up,
/// no tab is added or lost); Esc cancels; `r` restarts again.
#[test]
fn test_reset_restarts_claude_in_the_same_tab() {
    let harness = ManagerHarness::new();
    let mut tui = harness.start_tui();

    wizard_pick_dir(&mut tui, &harness.dirs[0]);
    tui.send_keys(ALT_N);
    wizard_pick_dir(&mut tui, &harness.dirs[1]);
    let n0 = harness.dirs[0].file_name().unwrap().to_str().unwrap();
    let n1 = harness.dirs[1].file_name().unwrap().to_str().unwrap();
    tui.wait_for(n1, Region::TabBar, WAIT);
    // The tab's label can be drawn before its claude printed the banner.
    tui.wait_until(
        |s| extract_nonce(&s.region_text(Region::Pane)).is_some(),
        WAIT,
    );
    let before = current_nonce(&tui);

    // Esc leaves everything alone.
    tui.send_keys(ALT_E);
    tui.wait_for("new conversation", Region::Screen, WAIT);
    tui.send_keys(ESC);
    tui.wait_until(|s| !s.contains("new conversation", Region::Screen), WAIT);
    assert_eq!(current_nonce(&tui), before);

    // `n`: a new claude process in the same tab.
    tui.send_keys(ALT_E);
    tui.wait_for("new conversation", Region::Screen, WAIT);
    tui.send_keys(b"n");
    tui.wait_until(
        |s| extract_nonce(&s.region_text(Region::Pane)).is_some_and(|n| n != before),
        WAIT,
    );
    let after_new = current_nonce(&tui);

    // `r`: restarted once more.
    tui.send_keys(ALT_E);
    tui.wait_for("restart & resume", Region::Screen, WAIT);
    tui.send_keys(b"r");
    tui.wait_until(
        |s| extract_nonce(&s.region_text(Region::Pane)).is_some_and(|n| n != after_new),
        WAIT,
    );

    // Still two tabs, in the same order, and the other one is untouched.
    let tabs = tui.screen_text(Region::TabBar);
    assert_eq!(tabs.matches(n0).count(), 1, "{tabs:?}");
    assert_eq!(tabs.matches(n1).count(), 1, "{tabs:?}");
    assert!(tabs.find(n0) < tabs.find(n1), "{tabs:?}");
    tui.send_keys(ALT_LEFT);
    tui.wait_until(
        |s| extract_nonce(&s.region_text(Region::Pane)).is_some_and(|n| n != before),
        WAIT,
    );

    tui.quit(WAIT);
}

/// Single-quote a string for safe inclusion in an SSH remote command.
/// Any embedded single quote is escaped as `'\''`.
fn shell_quote_ssh(s: &str) -> String {
    format!("'{}'", s.replace('\'', r"'\''"))
}

// ── `claudio --plain` ─────────────────────────────────────────────────────────

/// A fake claude that waits for a line, then exits with `status`.
fn write_exiting_claude(harness: &ManagerHarness, status: i32) {
    use std::os::unix::fs::PermissionsExt;
    let script = format!(
        "#!/bin/sh\n[ \"$1\" = \"--help\" ] && exit 0\n[ \"$1\" = \"--version\" ] && echo 'claude 0.0.0-fake' && exit 0\n\
         echo FAKE_CLAUDE_BANNER\nread line\nexit {status}\n"
    );
    fs::write(&harness.fake_claude, script).expect("write exiting claude");
    fs::set_permissions(&harness.fake_claude, fs::Permissions::from_mode(0o755))
        .expect("chmod exiting claude");
}

/// A fake claude that prints the arguments the user gave (not the ones the
/// daemon injects) as `ARG<..>`, then behaves like the default one.
fn write_argv_claude(harness: &ManagerHarness) {
    use std::os::unix::fs::PermissionsExt;
    let script = r#"#!/bin/sh
[ "$1" = "--version" ] && echo 'claude 0.0.0-fake' && exit 0
[ "$1" = "--help" ] && exit 0
printf 'FAKE_CLAUDE_BANNER nonce=%s_%s' "$$" "$RANDOM"
for a in "$@"; do
    case "$a" in '{'*|--settings|--allow-dangerously-skip-permissions) ;; *) printf ' ARG<%s>' "$a" ;; esac
done
echo
exec cat
"#;
    fs::write(&harness.fake_claude, script).expect("write argv claude");
    fs::set_permissions(&harness.fake_claude, fs::Permissions::from_mode(0o755))
        .expect("chmod argv claude");
}

/// Wait (bounded) until the daemon has no session left.
fn wait_no_sessions(harness: &ManagerHarness) {
    let deadline = Instant::now() + WAIT;
    loop {
        let listed = harness.claudio_output(&["sessions"]);
        if listed.contains("no sessions") && harness.journal_sessions().is_empty() {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "a session is left in the daemon:\n{listed}\njournal: {:?}",
            harness.journal_sessions()
        );
        thread::sleep(Duration::from_millis(100));
    }
}

/// The session fills the screen (no tab bar, no status bar), runs in the
/// current directory with claude's args, and leaves no state.json behind.
#[test]
fn test_plain_is_the_bare_session_full_screen() {
    let harness = ManagerHarness::new();
    write_argv_claude(&harness);
    let mut tui = harness.start_plain_with(&["-c", "hello"], |_| {});

    // The banner is on the first row: nothing is drawn above the pane.
    tui.wait_for("FAKE_CLAUDE_BANNER", Region::TabBar, WAIT);
    let screen = tui.screen_text(Region::Screen);
    assert!(screen.contains("ARG<-c> ARG<hello>"), "{screen}");
    assert!(!screen.contains("Alt+h help"), "no status bar:\n{screen}");
    assert!(!screen.contains("│"), "no tab bar:\n{screen}");

    let listed = harness.claudio_output(&["sessions"]);
    assert!(
        listed.contains(harness.dirs[0].to_str().unwrap()),
        "claude runs in the current directory:\n{listed}"
    );
    assert!(
        !harness.state_json().exists(),
        "plain mode never writes state.json"
    );

    // Input reaches claude.
    tui.send_keys(b"typed\r");
    tui.wait_for("typed", Region::Screen, WAIT);
    assert!(!harness.state_json().exists());
    drop(tui);
}

/// Manager keys are claude's here: Alt+n opens no wizard and Alt+q does not
/// quit; what is typed next reaches the session.
#[test]
fn test_plain_forwards_manager_keys_to_claude() {
    let harness = ManagerHarness::new();
    let mut tui = harness.start_plain_with(&[], |_| {});

    tui.send_keys(ALT_N);
    tui.send_keys(b"after-n\r");
    tui.wait_for("after-n", Region::Screen, WAIT);
    let screen = tui.screen_text(Region::Screen);
    assert!(!screen.contains("New session"), "no wizard:\n{screen}");

    tui.send_keys(ALT_Q);
    tui.send_keys(b"after-q\r");
    tui.wait_for("after-q", Region::Screen, WAIT);
    assert!(
        matches!(tui.child.try_wait(), Ok(None)),
        "Alt+q must not quit"
    );

    // Alt+Shift+1 is not a tab switch either: it is just forwarded.
    tui.send_keys(ALT_SHIFT_1);
    tui.send_keys(b"after-1\r");
    tui.wait_for("after-1", Region::Screen, WAIT);
    drop(tui);
}

/// The env-recording fakes never write the inherited environment into a
/// fixture (C1, E3): a sentinel secret in this test process's env reaches
/// claude's process (inherited through the UI and the daemon: the record
/// says it is set) and its value lands in no file under the harness root,
/// which is 0700, with the record 0600. The suite runs single-threaded, so
/// setting the process env is safe.
#[test]
fn test_env_recording_fakes_keep_inherited_secrets_out_of_fixtures() {
    use std::os::unix::fs::PermissionsExt;
    const SENTINEL_KEY: &str = "CL_TEST_SENTINEL_SECRET";
    let sentinel = format!("sentinel-secret-{}", std::process::id());
    std::env::set_var(SENTINEL_KEY, &sentinel);
    let harness = ManagerHarness::new();
    let env_file = harness.root.join("plain.env");
    harness.write_env_recording_fake_claude(
        &env_file,
        &["ANTHROPIC_API_KEY"],
        &[SENTINEL_KEY, "CLAUDECODE"],
    );
    let tui = harness.start_plain_with(&[], |_| {});
    std::env::remove_var(SENTINEL_KEY);
    let env = fs::read_to_string(&env_file).expect("env recorded");
    drop(tui);
    assert!(env.contains("ANTHROPIC_API_KEY=test-key-not-real"), "{env}");
    assert!(
        env.lines().any(|l| l == format!("{SENTINEL_KEY}=<set>")),
        "claude's process never inherited the sentinel: {env}"
    );

    let mut files = vec![];
    let mut stack = vec![harness.root.clone()];
    while let Some(dir) = stack.pop() {
        for entry in fs::read_dir(&dir).unwrap().flatten() {
            let kind = entry.file_type().unwrap();
            if kind.is_dir() {
                stack.push(entry.path());
            } else if kind.is_file() {
                files.push(entry.path());
            }
        }
    }
    assert!(files.contains(&env_file), "{files:?}");
    for file in &files {
        let bytes = fs::read(file).unwrap_or_default();
        assert!(
            !String::from_utf8_lossy(&bytes).contains(&sentinel),
            "the inherited sentinel's value landed in {file:?}"
        );
    }
    let mode = |p: &std::path::Path| fs::metadata(p).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode(&harness.root), 0o700, "the fixture root is private");
    assert_eq!(mode(&env_file), 0o600, "the record is private");
}

/// When claude ends (Ctrl+D), the UI exits with status 0 and no session
/// remains in the daemon or its journal, and no state.json was written.
#[test]
fn test_plain_exits_when_claude_ends_and_leaves_nothing() {
    let harness = ManagerHarness::new();
    let mut tui = harness.start_plain_with(&[], |_| {});
    assert!(!harness
        .claudio_output(&["sessions"])
        .contains("no sessions"));

    tui.send_keys(b"\x04");
    assert_eq!(tui.wait_exit_code(WAIT), 0);
    wait_no_sessions(&harness);
    assert!(!harness.state_json().exists());

    // A bare manager started afterwards has nothing to show but its wizard.
    let mut manager = harness.start_tui();
    manager.wait_for("New session", Region::Screen, WAIT);
    manager.quit(WAIT);
}

/// A plain session is not the manager's: the daemon does not journal it, and
/// a manager started next to it neither shows it nor resumes it.
#[test]
fn test_a_plain_session_is_not_a_manager_tab() {
    let harness = ManagerHarness::new();
    let mut plain = harness.start_plain_with(&[], |_| {});
    plain.wait_for("FAKE_CLAUDE_BANNER", Region::Screen, WAIT);
    assert!(!harness
        .claudio_output(&["sessions"])
        .contains("no sessions"));
    assert!(harness.journal_sessions().is_empty(), "not journaled");

    // With no session of its own, the manager opens its wizard.
    let mut manager = harness.start_tui();
    manager.wait_for("New session", Region::Screen, WAIT);
    let tabs = manager.screen_text(Region::TabBar);
    assert!(
        tabs.trim().is_empty(),
        "no tab for the plain session: {tabs:?}"
    );
    manager.send_keys(ESC);
    manager.wait_until(|s| !s.contains("New session", Region::Screen), WAIT);
    manager.quit(WAIT);

    // The plain session ran on, untouched.
    plain.send_keys(b"still-here\r");
    plain.wait_for("still-here", Region::Screen, WAIT);
    drop(plain);
}

/// Claude's non-zero status is the UI's, and the dormant session it leaves is
/// killed rather than recovered later.
#[test]
fn test_plain_exit_status_is_claudes() {
    let harness = ManagerHarness::new();
    write_exiting_claude(&harness, 7);
    let mut tui = harness.start_plain_with(&[], |_| {});

    tui.send_keys(b"go\r");
    assert_eq!(tui.wait_exit_code(WAIT), 7);
    wait_no_sessions(&harness);
}

/// A closed terminal (SIGHUP) takes the session with it.
#[test]
fn test_plain_hangup_kills_the_session() {
    let harness = ManagerHarness::new();
    let mut tui = harness.start_plain_with(&[], |_| {});
    assert!(!harness
        .claudio_output(&["sessions"])
        .contains("no sessions"));

    let pid = tui.child.process_id().expect("claudio pid");
    // SAFETY: kill(2) has no preconditions.
    unsafe { libc::kill(pid as libc::pid_t, libc::SIGHUP) };
    tui.wait_exit(WAIT);
    wait_no_sessions(&harness);
    assert!(!harness.state_json().exists());
}

/// `--plain -p` (and --print, --api) is rejected with a hint, without
/// starting claude.
#[test]
fn test_plain_rejects_print_mode() {
    let harness = ManagerHarness::new();
    let marker = harness.root.join("claude-ran");
    harness.write_marker_fake_claude(&marker);

    let res = std::process::Command::new(BINARY)
        .args(["--plain", "-p", "hi"])
        .env_clear()
        .env("PATH", std::env::var_os("PATH").unwrap_or_default())
        .env("XDG_RUNTIME_DIR", &harness.runtime_dir)
        .env("XDG_CONFIG_HOME", &harness.config_home)
        .env("HOME", &harness.home)
        .env("CLAUDIO_CLAUDE_PATH", &harness.fake_claude)
        .output()
        .expect("run claudio --plain -p");
    assert_eq!(res.status.code(), Some(2));
    let stderr = String::from_utf8_lossy(&res.stderr);
    assert!(
        stderr.contains("-p is not supported with --plain"),
        "{stderr}"
    );
    assert!(!marker.exists(), "claude must not run");
}

// ── Resume ───────────────────────────────────────────────────────────────────

/// Write one claude transcript for `dir` in `home`, filed the way claude
/// files it (under the resolved path).
fn write_transcript(home: &std::path::Path, dir: &std::path::Path) {
    write_transcript_saying(home, dir, "PROBE-PROMPT hello");
}

/// [`write_transcript`] whose one prompt is `prompt`.
fn write_transcript_saying(home: &std::path::Path, dir: &std::path::Path, prompt: &str) {
    let real = fs::canonicalize(dir).unwrap();
    let encoded: String = real
        .to_string_lossy()
        .chars()
        .map(|c| if c.is_alphanumeric() { c } else { '-' })
        .collect();
    let pdir = home.join(".claude/projects").join(encoded);
    fs::create_dir_all(&pdir).unwrap();
    let rec = serde_json::json!({
        "type": "user", "cwd": real.to_string_lossy(),
        "message": {"role": "user", "content": prompt},
    });
    fs::write(
        pdir.join("11111111-2222-3333-4444-555555555555.jsonl"),
        format!("{rec}\n"),
    )
    .unwrap();
}

/// A directory with an earlier claude conversation offers to resume it
/// (picked with the browser's "start here").
#[test]
fn test_wizard_start_here_offers_resume() {
    let h = ManagerHarness::new();
    write_transcript(&h.home, &h.dirs[0]);
    let mut tui = h.start_tui();
    tui.wait_for("Explore local dirs", Region::Screen, WAIT);
    tui.send_keys(ENTER); // Explore → browser at ~/
    tui.wait_for("start here", Region::Screen, WAIT);
    tui.send_keys(CTRL_U);
    thread::sleep(Duration::from_millis(100));
    tui.send_paste(&format!("{}/", h.dirs[0].display()));
    thread::sleep(Duration::from_millis(500));
    tui.send_keys(ENTER);
    thread::sleep(Duration::from_millis(1500));
    tui.wait_for("resume?", Region::Screen, WAIT);
}

/// The first screen's "Search conversations" row finds a conversation on
/// the connected hosts, lists it with its host, and Enter resumes it in its
/// folder. (The harness has no CLAUDE_CONFIG_DIR: transcripts are under
/// `$HOME/.claude/projects`.)
#[test]
fn test_wizard_search_row_finds_and_resumes_a_conversation() {
    let h = ManagerHarness::new();
    write_transcript_saying(&h.home, &h.dirs[0], "explain the zyzzyva please");
    let mut tui = h.start_tui();
    tui.wait_for("Explore local dirs", Region::Screen, WAIT);
    tui.send_keys(b"zyzzyva");
    tui.wait_for("Search conversations for “zyzzyva”", Region::Screen, WAIT);
    tui.send_keys(ENTER);
    tui.wait_for("1 conversations", Region::Screen, WAIT);
    tui.wait_for("local  ", Region::Screen, WAIT);
    // The row may be cut at the pane's width (a long temp folder on macOS).
    tui.wait_for("explain the z", Region::Screen, WAIT);
    tui.send_keys(ENTER);
    // The fake prints its argv on one long line, wrapped where its pid's length puts it.
    tui.wait_until(
        |s| {
            s.region_text(Region::Pane)
                .replace('\n', "")
                .contains("--resume 11111111-2222")
        },
        WAIT,
    );
    tui.quit(WAIT);
}

/// The same when the directory is picked from the first screen's recent list.
#[test]
fn test_wizard_recent_dir_offers_resume() {
    let h = ManagerHarness::new();
    write_transcript(&h.home, &h.dirs[0]);
    let state = h.config_home.join("claudio/state.json");
    fs::create_dir_all(state.parent().unwrap()).unwrap();
    let dir = h.dirs[0].to_string_lossy().into_owned();
    fs::write(
        &state,
        serde_json::json!({"recent_dirs": {"local": [dir]}}).to_string(),
    )
    .unwrap();
    let mut tui = h.start_tui();
    tui.wait_for("Explore local dirs", Region::Screen, WAIT);
    thread::sleep(Duration::from_millis(500));
    tui.send_keys(DOWN_ARROW);
    thread::sleep(Duration::from_millis(200));
    tui.send_keys(ENTER);
    thread::sleep(Duration::from_millis(1500));
    tui.wait_for("resume?", Region::Screen, WAIT);
}

// ── Reader view ───────────────────────────────────────────────────────────────

/// The answer the reader test's fake claude writes: text, an inline and a
/// display formula, and a list.
const ANSWER: &str = "The roots of <latex>ax^2 + bx + c = 0</latex> are\n\n\
    <latex>x = \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}</latex>\n\n\
    - first item\n- second item";

/// A fake claude with a conversation of two answers in its transcript. It
/// prints neither, so what the reader shows comes from the transcript (via
/// the daemon); its SessionStart hook tells the daemon which transcript.
fn write_answers_fake_claude(h: &ManagerHarness) {
    let sid = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";
    let cwd = fs::canonicalize(&h.dirs[0]).unwrap();
    let project = h.home.join(".claude/projects").join(encode_cwd(&cwd));
    let prompt = |text: &str| serde_json::json!({"type": "user", "message": {"role": "user", "content": text}});
    let answer = |text: &str| {
        serde_json::json!({
            "type": "assistant",
            "message": {
                "model": "claude-fake",
                "content": [{"type": "text", "text": text}],
                "usage": {"input_tokens": 1, "output_tokens": 1},
            },
        })
    };
    let records = [
        prompt("Say hi"),
        answer("Hello there."),
        prompt("Explain the quadratic formula"),
        answer(ANSWER),
    ];
    let lines: Vec<String> = records.iter().map(|r| format!("'{r}'")).collect();
    let script = format!(
        r#"#!/bin/sh
if [ "$1" = "--version" ]; then echo "claude 0.0.0-fake"; exit 0; fi
if [ "$1" = "--help" ]; then exit 0; fi
mkdir -p "{project}"
printf '%s\n' {lines} > "{project}/{sid}.jsonl"
echo "FAKE_CLAUDE_BANNER pid=$$"
HOOK=$(printf '%s' "$2" | sed -n 's/.*"command":"\([^"]*__hook SessionStart[^"]*\)".*/\1/p')
printf '{{"session_id":"{sid}","source":"startup"}}' | eval "$HOOK"
exec cat
"#,
        project = project.display(),
        lines = lines.join(" "),
    );
    fs::write(&h.fake_claude, script).unwrap();
    fs::set_permissions(
        &h.fake_claude,
        std::os::unix::fs::PermissionsExt::from_mode(0o755),
    )
    .unwrap();
}

/// AC10: Alt+u opens the reader on the newest answer, laid out from the
/// transcript: its prompt in the header, text with the inline formula and
/// the display formula as their `<latex>` source (G5: formulas render in
/// the web UI only), the list; ← shows the older one, and Esc closes it.
#[test]
fn test_reader_shows_the_answers_with_formulas_as_source() {
    let h = ManagerHarness::new();
    write_answers_fake_claude(&h);
    let mut tui = h.start_tui();
    wizard_pick_dir(&mut tui, &h.dirs[0]);

    open_reader_once_answers_exist(&mut tui, "answer 2/2 · Explain the quadratic formula");
    tui.wait_for(
        "The roots of <latex>ax^2 + bx + c = 0</latex> are",
        Region::Pane,
        WAIT,
    );
    let pane = tui.screen_text(Region::Pane);
    let display = "<latex>x = \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}</latex>";
    assert!(pane.contains(display), "missing {display:?} in:\n{pane}");
    assert!(!pane.contains("ax²") && !pane.contains('─'), "{pane}");
    assert!(
        pane.contains("• first item") && pane.contains("• second item"),
        "{pane}"
    );

    tui.send_keys(LEFT_ARROW);
    tui.wait_for("answer 1/2 · Say hi", Region::Pane, WAIT);
    tui.wait_for("Hello there.", Region::Pane, WAIT);
    tui.send_keys(ESC);
    tui.wait_for("FAKE_CLAUDE_BANNER", Region::Pane, WAIT);
    assert!(!tui.screen_text(Region::Pane).contains("Hello there."));
    tui.send_keys(ALT_Q);
    tui.wait_exit(WAIT);
}

// ── Built-in extensions: diagram, search, snippets ───────────────────────────

/// A fake claude for the built-in extension tests: logs `<pwd> <args>` per
/// launch to `log`; unless resuming, writes `records` (JSON lines) as
/// conversation `sid` under its directory's project; prints a banner, turns
/// bracketed paste on, runs its SessionStart hook, then echoes lines.
fn write_conversation_fake_claude(
    h: &ManagerHarness,
    sid: &str,
    records: &[serde_json::Value],
    log: &std::path::Path,
) {
    let cwd = fs::canonicalize(&h.dirs[0]).unwrap();
    let project = h.home.join(".claude/projects").join(encode_cwd(&cwd));
    let lines: Vec<String> = records.iter().map(|r| format!("'{r}'")).collect();
    let script = format!(
        r#"#!/bin/sh
if [ "$1" = "--version" ]; then echo "claude 0.0.0-fake"; exit 0; fi
if [ "$1" = "--help" ]; then exit 0; fi
echo "$(pwd) $*" >> "{log}"
case "$*" in
  *--resume*) ;;
  *) mkdir -p "{project}"; printf '%s\n' {lines} > "{project}/{sid}.jsonl" ;;
esac
echo "FAKE_CLAUDE_BANNER pid=$$"
printf '\033[?2004h'
HOOK=$(printf '%s' "$2" | sed -n 's/.*"command":"\([^"]*__hook SessionStart[^"]*\)".*/\1/p')
printf '{{"session_id":"{sid}","source":"startup"}}' | eval "$HOOK"
while IFS= read -r line; do printf 'GOT %s\n' "$line"; done
"#,
        log = log.display(),
        project = project.display(),
        lines = lines.join(" "),
    );
    fs::write(&h.fake_claude, script).unwrap();
    fs::set_permissions(
        &h.fake_claude,
        std::os::unix::fs::PermissionsExt::from_mode(0o755),
    )
    .unwrap();
}

/// Open the reader (Alt+u) and wait for `header`. The reader asks the daemon
/// for the transcript once, when it opens, and the fake claude writes it (and
/// the SessionStart hook that tells the daemon its session id) a moment after
/// the tab appears; on a slow runner Alt+u can land first and get the final
/// "No answers yet". That answer is not wrong, only early, so close the reader
/// and ask again until the answers are there, within three DAEMON_WAITs.
fn open_reader_once_answers_exist(tui: &mut TuiProcess, header: &str) {
    let deadline = Instant::now() + DAEMON_WAIT * 3;
    loop {
        tui.send_keys(ALT_U);
        tui.wait_until(
            |s| s.contains("answer ", Region::Pane) || s.contains("No answers yet", Region::Pane),
            WAIT,
        );
        if tui.screen_text(Region::Pane).contains(header) {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "reader never showed {header:?}:\n{}",
            tui.screen_text(Region::Pane)
        );
        tui.send_keys(ESC);
        tui.wait_until(|s| !s.contains("No answers yet", Region::Pane), WAIT);
        std::thread::sleep(Duration::from_millis(500));
    }
}

fn user_record(text: &str, cwd: &std::path::Path) -> serde_json::Value {
    serde_json::json!({
        "type": "user",
        "cwd": cwd.display().to_string(),
        "message": {"role": "user", "content": text},
    })
}

fn assistant_record(text: &str, cwd: &std::path::Path) -> serde_json::Value {
    serde_json::json!({
        "type": "assistant",
        "cwd": cwd.display().to_string(),
        "message": {
            "model": "claude-fake",
            "content": [{"type": "text", "text": text}],
            "usage": {"input_tokens": 1, "output_tokens": 1},
        },
    })
}

/// G5: a ```mermaid answer is its source in the reader, a code block
/// (diagrams are drawn in the web UI only).
#[test]
fn test_reader_shows_a_mermaid_diagram_as_its_source() {
    let h = ManagerHarness::new();
    let cwd = fs::canonicalize(&h.dirs[0]).unwrap();
    let answer = "Here it is:\n\n```mermaid\nflowchart LR\n  alpha --> beta\n```\n";
    let records = [user_record("Draw it", &cwd), assistant_record(answer, &cwd)];
    let log = h.root.join("launches.log");
    write_conversation_fake_claude(&h, "dddddddd-eeee-4fff-8000-111111111111", &records, &log);
    let mut tui = h.start_tui();
    wizard_pick_dir(&mut tui, &h.dirs[0]);

    open_reader_once_answers_exist(&mut tui, "answer 1/1 · Draw it");
    tui.wait_for("  flowchart LR", Region::Pane, WAIT);
    let pane = tui.screen_text(Region::Pane);
    assert!(pane.contains("    alpha --> beta"), "{pane}");
    assert!(
        !pane.contains('┌') && !pane.contains('╭'),
        "no boxes:\n{pane}"
    );
    tui.send_keys(ESC);
    tui.wait_until(|s| !s.contains("answer 1/1", Region::Pane), WAIT);
    tui.send_keys(ALT_Q);
    tui.wait_exit(WAIT);
}

/// AC9: Alt+z s finds a conversation of another directory by a word in its
/// prompt, and Enter resumes it there in a new tab (`--resume <id>` reaches
/// claude).
#[test]
fn test_search_finds_and_resumes_a_conversation() {
    let h = ManagerHarness::new();
    let here = fs::canonicalize(&h.dirs[0]).unwrap();
    let there = fs::canonicalize(&h.dirs[1]).unwrap();
    let log = h.root.join("launches.log");
    let records = [user_record("Say hi", &here), assistant_record("Hi.", &here)];
    write_conversation_fake_claude(&h, "eeeeeeee-ffff-4000-8111-222222222222", &records, &log);
    // Another conversation, in the other directory.
    let other = "ffffffff-0000-4111-8222-333333333333";
    let project = h.home.join(".claude/projects").join(encode_cwd(&there));
    fs::create_dir_all(&project).unwrap();
    let lines = [
        user_record("Where is the needle in this haystack?", &there),
        assistant_record("Under the hay.", &there),
    ];
    let text: String = lines.iter().map(|l| format!("{l}\n")).collect();
    fs::write(project.join(format!("{other}.jsonl")), text).unwrap();

    let mut tui = h.start_tui();
    wizard_pick_dir(&mut tui, &h.dirs[0]);
    tui.send_keys(ALT_Z);
    tui.wait_for("search conversations", Region::Screen, WAIT);
    tui.send_keys(b"s");
    tui.wait_for("(Enter run · Esc cancel)", Region::Screen, WAIT);
    tui.send_keys(b"needle");
    tui.send_keys(ENTER);
    tui.wait_for("1 conversations · \"needle\"", Region::Screen, DAEMON_WAIT);
    tui.send_keys(ENTER);
    // The new launch runs in the other directory, resuming that conversation.
    let resumed = |log: &str| {
        log.lines().any(|l| {
            l.starts_with(&format!("{} ", there.display()))
                && l.ends_with(&format!("--resume {other}"))
        })
    };
    let deadline = Instant::now() + DAEMON_WAIT;
    while !resumed(&fs::read_to_string(&log).unwrap_or_default()) {
        assert!(
            Instant::now() < deadline,
            "no resume of {other} in {}",
            there.display()
        );
        thread::sleep(Duration::from_millis(100));
    }
    tui.send_keys(ALT_Q);
    tui.wait_exit(WAIT);
}

/// AC10: Alt+z p lists the snippets, the filter picks one, Enter pastes it
/// into claude without Enter; Alt+z P saves the last prompt as a snippet.
#[test]
fn test_snippets_paste_and_save_the_last_prompt() {
    let h = ManagerHarness::new();
    let here = fs::canonicalize(&h.dirs[0]).unwrap();
    let snippets = h.config_home.join("claudio/snippets");
    fs::create_dir_all(&snippets).unwrap();
    fs::write(snippets.join("review.md"), "Review this change carefully.").unwrap();
    fs::write(snippets.join("deploy.txt"), "Deploy to staging.").unwrap();
    let log = h.root.join("launches.log");
    let records = [
        user_record("Say hello to the world", &here),
        assistant_record("Hello, world.", &here),
    ];
    write_conversation_fake_claude(&h, "00000000-1111-4222-8333-444444444444", &records, &log);
    let mut tui = h.start_tui();
    wizard_pick_dir(&mut tui, &h.dirs[0]);

    tui.send_keys(ALT_Z);
    tui.wait_for("insert snippet", Region::Screen, WAIT);
    tui.send_keys(b"p");
    tui.wait_for("Snippets", Region::Screen, WAIT);
    tui.wait_for("Deploy to staging.", Region::Screen, WAIT);
    tui.send_keys(b"rev");
    tui.wait_until(|s| !s.contains("Deploy to staging.", Region::Screen), WAIT);
    tui.send_keys(ENTER);
    tui.wait_for("Review this change carefully.", Region::Pane, WAIT);
    thread::sleep(Duration::from_millis(300));
    assert!(
        !tui.screen_text(Region::Pane).contains("GOT"),
        "no Enter after the paste"
    );

    tui.send_keys(ALT_Z);
    tui.wait_for("save last prompt as snippet", Region::Screen, WAIT);
    tui.send_keys(b"P");
    tui.wait_for("saved snippet ", Region::StatusBar, DAEMON_WAIT);
    let saved: Vec<String> = fs::read_dir(&snippets)
        .unwrap()
        .map(|e| fs::read_to_string(e.unwrap().path()).unwrap())
        .collect();
    assert!(
        saved.iter().any(|t| t.contains("Say hello to the world")),
        "{saved:?}"
    );
    tui.send_keys(ALT_Q);
    tui.wait_exit(WAIT);
}

// ── Installing a missing claude ──────────────────────────────────────────────

/// A machine without claude gets it from the official installer at start
/// (`[claude] install = "auto"`), and its sessions use it. The installer is
/// faked and nothing real is reachable: `PATH` is one directory of the
/// test's, with a fake `curl` (its script puts a fake claude in
/// `~/.local/bin`, where the real installer puts claude) and links to the
/// few system tools the run needs, and the login shell is a stand-in that
/// only prints that `PATH`.
#[test]
fn test_missing_claude_is_installed_at_start() {
    use std::os::unix::fs::{symlink, PermissionsExt};
    use std::path::Path;
    // The daemon also looks for claude in these: one there means this
    // machine cannot play one without claude.
    for dir in ["/usr/bin", "/usr/local/bin", "/opt/homebrew/bin"] {
        if Path::new(dir).join("claude").exists() {
            eprintln!("skipped: {dir}/claude exists");
            return;
        }
    }
    let h = ManagerHarness::new();
    fs::write(
        h.config_home.join("claudio/config.toml"),
        "[claude]\nupdate_check = \"off\"\nremote_check = \"off\"\ninstall = \"auto\"\n",
    )
    .unwrap();
    let script = |path: &Path, text: &str| {
        fs::write(path, text).unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
    };
    let bin = h.root.join("bin");
    fs::create_dir_all(&bin).unwrap();
    for tool in ["sh", "bash", "cat", "cp", "mkdir"] {
        let real = ["/usr/bin", "/bin"]
            .iter()
            .map(|d| Path::new(d).join(tool))
            .find(|p| p.is_file())
            .unwrap_or_else(|| panic!("no {tool} in /usr/bin or /bin"));
        symlink(real, bin.join(tool)).unwrap();
    }
    let fake = h.root.join("installed-claude");
    script(
        &fake,
        "#!/bin/sh\n\
         if [ \"$1\" = \"--version\" ]; then echo '2.1.296 (Claude Code)'; exit 0; fi\n\
         if [ \"$1\" = \"--help\" ]; then exit 0; fi\n\
         echo \"FAKE_CLAUDE_BANNER args=$*\"\n\
         exec cat\n",
    );
    let log = h.root.join("curl.log");
    script(
        &bin.join("curl"),
        &format!(
            "#!/bin/sh\n\
             echo \"$*\" >> '{}'\n\
             echo 'mkdir -p \"$HOME/.local/bin\" && cp \"{}\" \"$HOME/.local/bin/claude\"'\n\
             echo 'echo claude installed'\n",
            log.display(),
            fake.display()
        ),
    );
    // Run as `$SHELL -l -i -c <script>`: the script, without rc files.
    let shell = h.root.join("login-shell");
    script(
        &shell,
        "#!/bin/sh\nfor arg; do script=$arg; done\nexec /bin/sh -c \"$script\"\n",
    );

    let mut tui = h.start_tui_with(|cmd| {
        cmd.env_remove("CLAUDIO_CLAUDE_PATH");
        cmd.env("PATH", &bin);
        cmd.env("SHELL", &shell);
    });
    tui.wait_for(
        "claude 2.1.296 installed on local; new sessions use it",
        Region::Screen,
        WAIT,
    );
    assert_eq!(
        fs::read_to_string(&log).unwrap(),
        "-fsSL https://claude.ai/install.sh\n"
    );
    assert!(h.home.join(".local/bin/claude").is_file());
    // The wizard is open (no sessions yet); the session runs the new claude.
    wizard_pick_dir(&mut tui, &h.dirs[0]);
    tui.quit(WAIT);
}

// ── Custom env (Alt+,) ────────────────────────────────────────────────────────

/// Where the env-recording fake claude of these tests writes: its own cwd,
/// so each session's last launch has its own record.
const ENV_RECORD: &str = "$PWD/claude.env";

/// A harness whose fake claude records `MY_VAR` and
/// `ANTHROPIC_DEFAULT_OPUS_MODEL` at each launch into its cwd.
fn env_harness() -> ManagerHarness {
    let harness = ManagerHarness::new();
    harness.write_env_recording_fake_claude(
        std::path::Path::new(ENV_RECORD),
        &["MY_VAR", "ANTHROPIC_DEFAULT_OPUS_MODEL"],
        &[],
    );
    harness
}

/// What the fake claude in `dir` recorded at its last launch (waits for it).
fn recorded_env(dir: &std::path::Path) -> String {
    let file = dir.join("claude.env");
    let deadline = Instant::now() + WAIT;
    loop {
        if let Ok(env) = fs::read_to_string(&file) {
            return env;
        }
        assert!(Instant::now() < deadline, "no launch recorded in {dir:?}");
        thread::sleep(Duration::from_millis(50));
    }
}

/// session-env.json, parsed (`null` while it does not exist).
fn session_env(harness: &ManagerHarness) -> serde_json::Value {
    let path = harness.config_home.join("claudio/session-env.json");
    fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or(serde_json::Value::Null)
}

/// The id state.json gives the session in `dir`.
fn sid_in(harness: &ManagerHarness, dir: &std::path::Path) -> String {
    let dir = dir.to_str().unwrap();
    let state = harness.read_state();
    let sessions = state["sessions"].as_array().cloned().unwrap_or_default();
    let session = sessions.iter().find(|s| s["cwd"] == dir);
    session.expect("the session is saved")["id"]
        .as_str()
        .unwrap()
        .to_owned()
}

/// Wait until session-env.json has (`want`) or has not an entry for `sid`.
fn wait_session_env(harness: &ManagerHarness, sid: &str, want: bool) {
    let deadline = Instant::now() + WAIT;
    while session_env(harness)["sessions"].get(sid).is_some() != want {
        assert!(Instant::now() < deadline, "session-env.json: {sid} {want}");
        thread::sleep(Duration::from_millis(50));
    }
}

/// In the open menu, on its open tab: `a`, the name, the value, saved.
fn add_var(tui: &mut TuiProcess, name: &str, value: &str) {
    tui.send_keys(b"a");
    tui.wait_for("name:", Region::Screen, WAIT);
    tui.send_keys(format!("{name}\r").as_bytes());
    tui.wait_for("\\n newline", Region::Screen, WAIT);
    tui.send_keys(format!("{value}\r").as_bytes());
    let row = format!("{name} = {value}");
    tui.wait_until(
        |s| s.contains(&row, Region::Screen) && !s.contains("\\n newline", Region::Screen),
        WAIT,
    );
}

/// Close the menu (Esc, alone: nothing follows it until it is gone).
fn close_env_menu(tui: &mut TuiProcess) {
    tui.send_keys(ESC);
    tui.wait_until(
        |s| !s.contains("applies on next start", Region::Screen),
        WAIT,
    );
}

/// AC4: Alt+, sets a global and a session var; a restart of the session gets
/// both (its own value wins), a second session only the global one; the
/// catalogue offers names and describes them; PATH is refused; closing the
/// session drops its entry; a terminal tab has no session tab and its shell
/// none of the vars.
#[test]
fn test_env_menu_sets_global_and_session_vars_for_the_next_start() {
    let harness = env_harness();
    let mut tui = harness.start_tui();
    wizard_pick_dir(&mut tui, &harness.dirs[0]);
    let first = recorded_env(&harness.dirs[0]);
    assert!(!first.contains("MY_VAR="), "{first}");

    tui.send_keys(ALT_COMMA);
    tui.wait_for("applies on next start or restart", Region::Screen, WAIT);
    // Typing part of a documented name offers it; added, it is described.
    tui.send_keys(b"a");
    tui.wait_for("name:", Region::Screen, WAIT);
    tui.send_keys(b"ANTHROPIC_DEF");
    tui.wait_for("ANTHROPIC_DEFAULT_OPUS_MODEL", Region::Screen, WAIT);
    tui.send_keys(b"AULT_OPUS_MODEL\r");
    tui.wait_for("\\n newline", Region::Screen, WAIT);
    tui.send_keys(b"opus-global\r");
    tui.wait_until(
        |s| {
            s.contains("ANTHROPIC_DEFAULT_OPUS_MODEL = opus-global", Region::Screen)
                && s.contains("Model ID that the opus alias resolves to", Region::Screen)
        },
        WAIT,
    );
    // PATH is refused and nothing is saved.
    tui.send_keys(b"aPATH\r");
    tui.wait_for("PATH: refused", Region::Screen, WAIT);
    tui.send_keys(CTRL_U);
    tui.send_keys(b"MY_VAR\r");
    tui.wait_for("\\n newline", Region::Screen, WAIT);
    tui.send_keys(b"global\r");
    tui.wait_until(
        |s| {
            s.contains("MY_VAR = global", Region::Screen)
                && !s.contains("\\n newline", Region::Screen)
        },
        WAIT,
    );
    // The session tab: this session's own value.
    tui.send_keys(b"\t");
    tui.wait_for("none yet", Region::Screen, WAIT);
    add_var(&mut tui, "MY_VAR", "session");
    close_env_menu(&mut tui);

    let config = fs::read_to_string(harness.config_home.join("claudio/config.toml")).unwrap();
    assert!(
        config.contains("ANTHROPIC_DEFAULT_OPUS_MODEL = \"opus-global\""),
        "{config}"
    );
    assert!(config.contains("MY_VAR = \"global\""), "{config}");
    assert!(!config.contains("PATH"), "{config}");
    let sid = sid_in(&harness, &harness.dirs[0]);
    let entry = &session_env(&harness)["sessions"][&sid];
    assert_eq!(entry["host"], "local");
    assert_eq!(entry["env"]["MY_VAR"], "session");

    // A restart gets both, the session's value winning.
    fs::remove_file(harness.dirs[0].join("claude.env")).unwrap();
    tui.send_keys(ALT_E);
    tui.wait_for("restart & resume", Region::Screen, WAIT);
    tui.send_keys(b"r");
    let env = recorded_env(&harness.dirs[0]);
    assert!(env.lines().any(|l| l == "MY_VAR=session"), "{env}");
    assert!(
        env.lines()
            .any(|l| l == "ANTHROPIC_DEFAULT_OPUS_MODEL=opus-global"),
        "{env}"
    );

    // A second session gets the global vars only.
    tui.send_keys(ALT_N);
    wizard_pick_dir(&mut tui, &harness.dirs[1]);
    let env = recorded_env(&harness.dirs[1]);
    assert!(env.lines().any(|l| l == "MY_VAR=global"), "{env}");

    // Closing the first session drops its entry.
    tui.send_keys(ALT_LEFT);
    tui.send_keys(ALT_X);
    tui.wait_for("Kill session", Region::Screen, WAIT);
    tui.send_keys(b"y");
    wait_session_env(&harness, &sid, false);

    // A terminal tab: no session tab, and its shell has none of the vars.
    tui.send_keys(ALT_C);
    tui.wait_for("$ term@local", Region::TabBar, WAIT);
    tui.wait_for("$", Region::Pane, WAIT);
    tui.send_keys(ALT_COMMA);
    tui.wait_for("a terminal tab runs no claude", Region::Screen, WAIT);
    close_env_menu(&mut tui);
    tui.send_keys(b"echo \"[${MY_VAR:-unset}]\"\r");
    tui.wait_for("[unset]", Region::Pane, WAIT);
    tui.quit(WAIT);
}

/// AC4: a clean exit of a session (Ctrl+D) drops its custom env.
#[test]
fn test_env_of_a_session_goes_with_its_clean_exit() {
    let harness = env_harness();
    let mut tui = harness.start_tui();
    wizard_pick_dir(&mut tui, &harness.dirs[0]);
    tui.send_keys(ALT_COMMA);
    tui.wait_for("applies on next start or restart", Region::Screen, WAIT);
    tui.send_keys(b"\t");
    tui.wait_for("none yet", Region::Screen, WAIT);
    add_var(&mut tui, "MY_VAR", "mine");
    close_env_menu(&mut tui);
    let sid = sid_in(&harness, &harness.dirs[0]);
    wait_session_env(&harness, &sid, true);

    tui.send_keys(b"\x04");
    tui.wait_for("session ended", Region::Screen, WAIT);
    wait_session_env(&harness, &sid, false);
    tui.send_keys(ESC);
    tui.wait_until(|s| !s.contains("New session", Region::Screen), WAIT);
    tui.quit(WAIT);
}

/// AC5: a session's own var survives a daemon stop: a new TUI recovers the
/// session (through the composer) with it.
#[test]
fn test_env_of_a_session_survives_a_daemon_stop_and_recovery() {
    let harness = env_harness();
    let mut tui = harness.start_tui();
    wizard_pick_dir(&mut tui, &harness.dirs[0]);
    tui.send_keys(ALT_COMMA);
    tui.wait_for("applies on next start or restart", Region::Screen, WAIT);
    tui.send_keys(b"\t");
    tui.wait_for("none yet", Region::Screen, WAIT);
    add_var(&mut tui, "MY_VAR", "kept");
    close_env_menu(&mut tui);
    tui.quit(WAIT);

    harness.kill_daemon();
    fs::remove_file(harness.dirs[0].join("claude.env")).unwrap();
    let tui = harness.start_tui();
    let env = recorded_env(&harness.dirs[0]);
    assert!(env.lines().any(|l| l == "MY_VAR=kept"), "{env}");
    let sid = sid_in(&harness, &harness.dirs[0]);
    wait_session_env(&harness, &sid, true);
    drop(tui);
}

/// AC4: a `--plain` session gets the global vars (it has no menu).
#[test]
fn test_plain_session_gets_the_global_env() {
    let harness = env_harness();
    let config = harness.config_home.join("claudio/config.toml");
    let mut text = fs::read_to_string(&config).unwrap();
    text.push_str("\n[env]\nMY_VAR = \"plain\"\n");
    fs::write(&config, text).unwrap();
    let tui = harness.start_plain_with(&[], |_| {});
    let env = recorded_env(&harness.dirs[0]);
    assert!(env.lines().any(|l| l == "MY_VAR=plain"), "{env}");
    drop(tui);
}
