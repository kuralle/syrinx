interface Glide {
  readonly target: number;
  readonly at: number;
  readonly timeConstant: number;
}

export class FakeParam {
  value = 1;
  private glides: Glide[] = [];

  setTargetAtTime(target: number, at: number, timeConstant: number): void {
    this.glides.push({ target, at, timeConstant });
  }
  setValueAtTime(target: number, at: number): void {
    this.glides.push({ target, at, timeConstant: Number.MIN_VALUE });
  }
  cancelScheduledValues(from: number): void {
    this.glides = this.glides.filter(({ at }) => at < from);
  }
  at(time: number): number {
    let value = this.value;
    this.glides.forEach(({ target, at, timeConstant }, i) => {
      const until = Math.min(time, this.glides[i + 1]?.at ?? time);
      if (until > at) value = target + (value - target) * Math.exp(-(until - at) / timeConstant);
    });
    return value;
  }
}
