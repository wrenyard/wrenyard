import type { CiLogPage } from '@wrenyard/protocol/workspace';

type Chunk = Pick<CiLogPage['chunks'][number], 's' | 'd'>;
interface Style { color?: number; bold: boolean; dim: boolean }
interface State extends Style {
  mode: 'text' | 'escape' | 'csi' | 'osc' | 'osc-escape';
  parameters: string;
}

function applySgr(state: State) {
  if (!/^[\d;:]*$/.test(state.parameters)) return;
  const parameters = state.parameters.split(';');
  for (let index = 0; index < parameters.length; index++) {
    const code = Number(parameters[index]);
    if (code === 38 || code === 48 || code === 58) {
      // Skip the arguments to an unsupported indexed or RGB color command.
      if (parameters[index + 1] === '5') index += 2;
      else if (parameters[index + 1] === '2') index += 4;
    } else if (code === 0) {
      state.color = undefined;
      state.bold = state.dim = false;
    } else if (code === 1) state.bold = true;
    else if (code === 2) state.dim = true;
    else if (code === 22) state.bold = state.dim = false;
    else if (code === 39) state.color = undefined;
    else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) state.color = code;
  }
}

function isText(code: number) {
  return code === 9 || code === 10 || code === 13 || (code >= 32 && (code < 127 || code > 159));
}

function consumeControl(state: State, code: number, character: string): boolean {
  if (state.mode === 'osc' || state.mode === 'osc-escape') {
    // OSC is terminated by BEL or ST (ESC backslash or its single-byte form).
    if (code === 7 || code === 0x9c || (state.mode === 'osc-escape' && character === '\\')) state.mode = 'text';
    else state.mode = code === 27 ? 'osc-escape' : 'osc';
    return true;
  }
  if (state.mode === 'csi') {
    if (code >= 0x20 && code <= 0x3f) {
      state.parameters += character;
      return true;
    }
    state.mode = 'text';
    if (code >= 0x40 && code <= 0x7e) {
      if (character === 'm') applySgr(state);
      return true;
    }
  }
  if (state.mode === 'escape') {
    state.mode = 'text';
    if (character === '[') { state.mode = 'csi'; state.parameters = ''; return true; }
    if (character === ']') { state.mode = 'osc'; return true; }
    if (code >= 0x30 && code <= 0x7e) return true;
  }
  if (code === 27) state.mode = 'escape';
  else if (code === 0x9b) { state.mode = 'csi'; state.parameters = ''; }
  else if (code === 0x9d) state.mode = 'osc';
  return !isText(code);
}

export function parseCiAnsi(chunks: readonly Chunk[]) {
  const states: Record<Chunk['s'], State> = {
    out: { mode: 'text', parameters: '', bold: false, dim: false },
    err: { mode: 'text', parameters: '', bold: false, dim: false },
  };
  const spans: (Style & { stream: Chunk['s']; text: string })[] = [];
  // Chunks arrive in display order, but each pipe can split an escape independently.
  for (const { s: stream, d: data } of chunks) {
    const state = states[stream];
    let start = 0;
    const emit = (end: number) => {
      if (end <= start) return;
      const { color, bold, dim } = state;
      spans.push({ stream, text: data.slice(start, end), color, bold, dim });
    };
    for (let index = 0; index < data.length; index++) {
      const code = data.charCodeAt(index);
      if (state.mode === 'text' && isText(code)) continue;
      emit(index);
      start = consumeControl(state, code, data[index]) ? index + 1 : index;
    }
    emit(data.length);
  }
  return spans;
}
