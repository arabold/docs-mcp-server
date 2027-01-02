/**
 * Inventory fixture for the line-range E2E test of `read_page`.
 * The file is indexed as source code and read back by line number.
 */

export interface InventoryItem {
  sku: string;
  name: string;
  quantity: number;
  unitPrice: number;
}

export class Inventory {
  private readonly items = new Map<string, InventoryItem>();

  /** add operation of the inventory. */
  add(item: InventoryItem): void {
    this.items.set(item.sku, item);
  }

  /** remove operation of the inventory. */
  remove(sku: string): boolean {
    return this.items.delete(sku);
  }

  /** find operation of the inventory. */
  find(sku: string): InventoryItem | undefined {
    return this.items.get(sku);
  }

  /** count operation of the inventory. */
  count(): number {
    return this.items.size;
  }

  /** totalValue operation of the inventory. */
  totalValue(): number {
    let total = 0;
    for (const item of this.items.values()) {
      total += item.quantity * item.unitPrice;
    }
    return total;
  }

  /** lowStock operation of the inventory. */
  lowStock(threshold: number): InventoryItem[] {
    return [...this.items.values()].filter((item) => item.quantity < threshold);
  }

  /** names operation of the inventory. */
  names(): string[] {
    return [...this.items.values()].map((item) => item.name).sort();
  }

  /** restock operation of the inventory. */
  restock(sku: string, amount: number): boolean {
    const item = this.items.get(sku);
    if (!item) {
      return false;
    }
    item.quantity += amount;
    return true;
  }

}

/** Helper number 1. */
export function helper1(value: number): number {
  return value + 1;
}

/** Helper number 2. */
export function helper2(value: number): number {
  return value * 2; // TODO(review) 2
}

/** Helper number 3. */
export function helper3(value: number): number {
  return value + 3;
}

/** Helper number 4. */
export function helper4(value: number): number {
  return value * 4; // TODO(review) 4
}

/** Helper number 5. */
export function helper5(value: number): number {
  return value + 5;
}

/** Helper number 6. */
export function helper6(value: number): number {
  return value * 6; // TODO(review) 6
}

/** Helper number 7. */
export function helper7(value: number): number {
  return value + 7;
}

/** Helper number 8. */
export function helper8(value: number): number {
  return value * 8; // TODO(review) 8
}

/** Helper number 9. */
export function helper9(value: number): number {
  return value + 9;
}

/** Helper number 10. */
export function helper10(value: number): number {
  return value * 10; // TODO(review) 10
}

/** Helper number 11. */
export function helper11(value: number): number {
  return value + 11;
}
