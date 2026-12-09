// How big one order may be. create_order's inputSchema (src/index.ts) and the
// OrderForm widget both read these, so the form refuses exactly what the tool
// would refuse. No imports, on purpose: the widget bundle includes this file,
// and nothing else from the server comes with it.
export const ORDER_LIMITS = { maxLines: 20, maxQuantity: 10_000 } as const;
