class TinyASRResampler extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / 16000;
    this.position = 0;
    this.previousInput = 0;
    this.previousSample = 0;
    this.output = [];
  }

  process(inputs) {
    const input = inputs[0][0];
    if (!input) return true;
    const ratio = this.ratio;
    const length = input.length;
    const smoothed = new Float32Array(length);
    for (let index = 0; index < length; index++) {
      const previous = index > 0 ? input[index - 1] : this.previousInput;
      const current = input[index];
      const next = index + 1 < length ? input[index + 1] : current;
      smoothed[index] = ratio >= 2 ? (previous + current + next) / 3 : current;
    }
    let position = this.position;
    while (position < length - 1) {
      const index = Math.floor(position);
      const fraction = position - index;
      const previous = index < 0 ? this.previousSample : smoothed[index];
      const next = smoothed[index + 1];
      this.output.push(previous + (next - previous) * fraction);
      position += ratio;
    }
    this.position = position - length;
    this.previousInput = input[length - 1];
    this.previousSample = smoothed[length - 1];
    if (this.output.length >= 640) {
      const chunk = Float32Array.from(this.output);
      this.output = [];
      this.port.postMessage(chunk, [chunk.buffer]);
    }
    return true;
  }
}

registerProcessor("tinyasr-resampler", TinyASRResampler);
