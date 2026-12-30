//! Input modes at the beginning of the retained replay, not at its live end.
//! After enough TUI output, the mouse-enable sequence is no longer in scrollback.
//! A fresh xterm otherwise handles the wheel as local scrolling or cursor keys.
use vte::{Params, Parser, Perform};

#[derive(Default)]
pub(crate) struct ReplayMouse {
    // No std/OSC allocation in vte; we do not need any OSC payload for this state.
    parser: Parser<16>,
    modes: MouseModes,
}

#[derive(Default)]
struct MouseModes {
    tracking: Option<u16>,
    encoding: Option<u16>,
}

impl ReplayMouse {
    pub(crate) fn discard(&mut self, bytes: &[u8]) {
        self.parser.advance(&mut self.modes, bytes);
    }

    pub(crate) fn prefix(&self, output: &mut Vec<u8>) {
        for mode in [self.modes.tracking, self.modes.encoding].into_iter().flatten() {
            output.extend_from_slice(format!("\x1b[?{mode}h").as_bytes());
        }
    }
}

impl Perform for MouseModes {
    fn csi_dispatch(&mut self, params: &Params, intermediates: &[u8], ignore: bool, action: char) {
        if ignore || intermediates != b"?" || !matches!(action, 'h' | 'l') {
            return;
        }
        // Match the pinned xterm.js 6 InputHandler: tracking and encoding are
        // separate, mutually exclusive groups. Resetting any member of a group
        // resets that group, even if another member was most recently enabled.
        for param in params {
            let Some(&mode) = param.first() else { continue };
            let slot = match mode {
                9 | 1000 | 1002 | 1003 => &mut self.tracking,
                1006 | 1016 => &mut self.encoding,
                _ => continue,
            };
            *slot = (action == 'h').then_some(mode);
        }
    }

    fn esc_dispatch(&mut self, intermediates: &[u8], ignore: bool, byte: u8) {
        if !ignore && intermediates.is_empty() && byte == b'c' {
            *self = Self::default(); // RIS
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn prefix(chunks: &[&[u8]]) -> Vec<u8> {
        let mut checkpoint = ReplayMouse::default();
        for chunk in chunks {
            checkpoint.discard(chunk);
        }
        let mut out = Vec::new();
        checkpoint.prefix(&mut out);
        out
    }

    #[test]
    fn tracks_vt_modes_across_trim_boundaries_with_xterm_reset_semantics() {
        let bytes = b"\x1b[?1000;1006h\x1b[?1003h\x1b[?1016h";
        for i in 0..=bytes.len() {
            assert_eq!(prefix(&[&bytes[..i], &bytes[i..]]), b"\x1b[?1003h\x1b[?1016h");
        }
        assert_eq!(prefix(&[bytes, b"\x1b[?1000l"]), b"\x1b[?1016h");
        assert!(prefix(&[bytes, b"\x1b[?9;1006l"]).is_empty());
        assert!(prefix(&[bytes, b"\x1bc"]).is_empty());
    }

    #[test]
    fn ordinary_text_queries_and_other_controls_are_not_mouse_modes() {
        assert!(prefix(&[b"[?1000h\x1b[1000h\x1b[?1006$p\x1b]0;[?1003h\x07\x1bPq[?1016h\x1b\\"]).is_empty());
    }
}
