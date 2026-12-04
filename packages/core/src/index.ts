// Placeholder so the toolchain has something to build and test.
// LLD-02 replaces this package with the real core library.

export const PRODUCT_NAME = "Commons";

export function productName(): string {
  return PRODUCT_NAME;
}
