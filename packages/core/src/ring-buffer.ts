const INITIAL_SLOTS = 16;

export class RingBuffer<T> {
  private slots: (T | undefined)[];
  private head = 0;
  private count = 0;
  private readonly maxCapacity: number;

  constructor(maxCapacity: number) {
    if (!(maxCapacity >= 1)) {
      throw new Error(`RingBuffer capacity must be >= 1, got ${String(maxCapacity)}`);
    }
    this.maxCapacity = Math.floor(maxCapacity);
    this.slots = new Array<T | undefined>(nextPowerOfTwo(Math.min(INITIAL_SLOTS, this.maxCapacity)));
  }

  get length(): number {
    return this.count;
  }

  get capacity(): number {
    return this.maxCapacity;
  }

  push(item: T): T | undefined {
    const evicted = this.count >= this.maxCapacity ? this.shift() : undefined;
    if (this.count === this.slots.length) this.grow();
    this.slots[this.slotIndex(this.count)] = item;
    this.count += 1;
    return evicted;
  }

  shift(): T | undefined {
    if (this.count === 0) return undefined;
    const item = this.slots[this.head];
    this.slots[this.head] = undefined;
    this.head = this.slotIndex(1);
    this.count -= 1;
    return item;
  }

  peek(): T | undefined {
    return this.count === 0 ? undefined : this.slots[this.head];
  }

  clear(): void {
    this.slots.fill(undefined);
    this.head = 0;
    this.count = 0;
  }

  toArray(): T[] {
    const items: T[] = [];
    for (let offset = 0; offset < this.count; offset += 1) {
      items.push(this.slots[this.slotIndex(offset)] as T);
    }
    return items;
  }

  private slotIndex(offset: number): number {
    return (this.head + offset) & (this.slots.length - 1);
  }

  private grow(): void {
    const next: (T | undefined)[] = this.toArray();
    next.length = this.slots.length * 2;
    this.slots = next;
    this.head = 0;
  }
}

function nextPowerOfTwo(value: number): number {
  let size = 1;
  while (size < value) size *= 2;
  return size;
}
