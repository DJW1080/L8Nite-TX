class TalkCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.frame = new Int16Array(7680);
    this.port.onmessage = event => {
      if (event.data?.finish && this.hold === event.data.id) {
        const pcm = this.frame.slice(0, this.used).buffer;
        this.port.postMessage({ id: this.hold, pcm, final: true }, [pcm]);
      }
      this.hold = typeof event.data === 'string' ? event.data : null;
      this.used = 0;
      this.peak = 0;
    };
  }

  process(inputs) {
    const channel = inputs[0][0];
    if (this.hold && channel) {
      for (const value of channel) {
        const sample = Math.max(-1, Math.min(1, value));
        this.peak = Math.max(this.peak, Math.abs(sample));
        this.frame[this.used++] = Math.round(sample * 32767);
        if (this.used === this.frame.length) {
          const pcm = this.frame.buffer;
          this.port.postMessage({ id: this.hold, pcm, peak: this.peak }, [pcm]);
          this.frame = new Int16Array(7680);
          this.used = 0;
          this.peak = 0;
        }
      }
    }
    // The output stays silent; the operator never hears a local microphone loop.
    return true;
  }
}
registerProcessor('talk-capture', TalkCapture);
