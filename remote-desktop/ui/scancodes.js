// KeyboardEvent.code to the scan codes RDP uses. 0xE000 marks an extended key.
// Lock keys are absent because their state is synchronized instead.

const SCANCODES = new Map();

function add(first, codes) {
  codes.split(' ').forEach((code, i) => SCANCODES.set(code, first + i));
}

add(0x01, 'Escape Digit1 Digit2 Digit3 Digit4 Digit5 Digit6 Digit7 Digit8 Digit9 Digit0 Minus Equal Backspace Tab');
add(0x10, 'KeyQ KeyW KeyE KeyR KeyT KeyY KeyU KeyI KeyO KeyP BracketLeft BracketRight Enter ControlLeft');
add(0x1e, 'KeyA KeyS KeyD KeyF KeyG KeyH KeyJ KeyK KeyL Semicolon Quote Backquote ShiftLeft Backslash');
add(0x2c, 'KeyZ KeyX KeyC KeyV KeyB KeyN KeyM Comma Period Slash ShiftRight NumpadMultiply AltLeft Space');
add(0x3b, 'F1 F2 F3 F4 F5 F6 F7 F8 F9 F10');
add(0x47, 'Numpad7 Numpad8 Numpad9 NumpadSubtract Numpad4 Numpad5 Numpad6 NumpadAdd Numpad1 Numpad2 Numpad3 Numpad0 NumpadDecimal');
add(0x56, 'IntlBackslash F11 F12 NumpadEqual');
add(0x64, 'F13 F14 F15 F16 F17 F18 F19 F20 F21 F22 F23');
add(0x70, 'KanaMode Lang2 Lang1 IntlRo');
add(0x76, 'F24');
add(0x79, 'Convert');
add(0x7b, 'NonConvert');
add(0x7d, 'IntlYen NumpadComma');
add(0xe01c, 'NumpadEnter ControlRight');
add(0xe035, 'NumpadDivide');
add(0xe037, 'PrintScreen AltRight');
add(0xe046, 'Pause Home ArrowUp PageUp');
add(0xe04b, 'ArrowLeft');
add(0xe04d, 'ArrowRight');
add(0xe04f, 'End ArrowDown PageDown Insert Delete');
add(0xe05b, 'MetaLeft MetaRight ContextMenu');

export function scancode(code) {
  return SCANCODES.get(code);
}
