"use client";

import dynamic from "next/dynamic";

// webpack puts its CSP nonce on the script tags it creates for lazy chunks, and react-remove-scroll (Radix scroll lock) on its <style>;
// both read `__webpack_nonce__`. Same approach as app/(admin)/visits/drawer-sheet.tsx; kept local until a shared helper exists.
declare let __webpack_nonce__: string | undefined;
function adoptNonce() {
  if (typeof document === "undefined" || __webpack_nonce__) return;
  const n = document.querySelector<HTMLScriptElement>("script[nonce]")?.nonce;
  if (n) __webpack_nonce__ = n;
}

// ssr:false: no server-rendered chunk preload (a <link rel=preload> without the CSP nonce is blocked). The panel code lives in its own chunk, fetched only when this component renders (the layout mounts it only when the assistant is enabled).
const Body = dynamic(() => import("./assistant-panel-body").then((m) => m.AssistantPanelBody), { ssr: false });

export function AssistantPanel() {
  adoptNonce(); // before <Body> starts loading its chunk
  return <Body />;
}
