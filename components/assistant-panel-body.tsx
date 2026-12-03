"use client";

import * as Dialog from "@radix-ui/react-dialog";
import { MessageCircle, X } from "lucide-react";
import { useEffect, useRef, useState, useTransition } from "react";
import { sendMessage } from "@/app/(admin)/assistant/actions";

const SUGGESTED = ["Total sales this month", "Who is present today?", "Sales per person, last 3 months", "How did Karthik do last week?"];

type Choice = { label: string; text: string };
type Msg = { who: "me" | "bot"; text: string; choices?: Choice[] };

export function AssistantPanelBody() {
  const [open, setOpen] = useState(false);
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [draft, setDraft] = useState("");
  const [pending, start] = useTransition();
  const end = useRef<HTMLDivElement>(null);

  useEffect(() => {
    end.current?.scrollIntoView?.({ block: "end" });
  }, [msgs, pending]);

  function send(text: string) {
    const t = text.trim();
    if (!t || pending) return;
    setMsgs((m) => [...m.map((x) => ({ ...x, choices: undefined })), { who: "me", text: t }]);
    setDraft("");
    start(async () => {
      const fd = new FormData();
      fd.set("message", t);
      let msg: Msg;
      try {
        const r = await sendMessage(null, fd);
        msg = r?.reply ? { who: "bot", text: r.reply.text, choices: r.reply.choices } : { who: "bot", text: r?.error ?? "Something went wrong. Try again." };
      } catch {
        msg = { who: "bot", text: "Something went wrong. Try again." };
      }
      setMsgs((m) => [...m, msg]);
    });
  }

  return (
    <>
      {/* Keeps the floating button off the last table rows. */}
      <div aria-hidden="true" className="h-20" />
      <Dialog.Root open={open} onOpenChange={setOpen}>
        <Dialog.Trigger className="fixed bottom-4 right-4 z-[1100] inline-flex min-h-11 items-center gap-2 rounded-full bg-primary px-5 font-semibold text-primary-foreground shadow-lg hover:bg-primary-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
          <MessageCircle className="size-5" aria-hidden="true" />
          Ask
        </Dialog.Trigger>
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-[1200] bg-foreground/30 max-[600px]:bg-background" />
          <Dialog.Content
            aria-describedby={undefined}
            data-slot="assistant-panel"
            className="fixed z-[1201] flex flex-col overflow-hidden border border-border bg-card text-foreground shadow-lg focus-visible:outline-none min-[601px]:bottom-20 min-[601px]:right-4 min-[601px]:max-h-[70vh] min-[601px]:w-[380px] min-[601px]:rounded-lg max-[600px]:inset-0 max-[600px]:h-dvh"
          >
            <div className="flex items-center justify-between border-b border-border px-4 py-2">
              <Dialog.Title className="text-lg font-semibold">Ask the assistant</Dialog.Title>
              <Dialog.Close aria-label="Close" className="inline-flex size-11 items-center justify-center rounded-md text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                <X className="size-5" aria-hidden="true" />
              </Dialog.Close>
            </div>
            <div role="log" aria-live="polite" aria-label="Conversation" className="flex min-h-40 flex-1 flex-col gap-2 overflow-y-auto p-4">
              {msgs.length === 0 && (
                <div className="flex flex-col gap-2">
                  <p className="text-sm text-muted-foreground">Try one of these:</p>
                  {SUGGESTED.map((q) => (
                    <button key={q} type="button" onClick={() => send(q)} className="min-h-11 rounded-md border border-border px-3 text-left text-sm hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring">
                      {q}
                    </button>
                  ))}
                </div>
              )}
              {msgs.map((m, i) => (
                <div key={i} className={m.who === "me" ? "self-end" : "self-start"}>
                  <p className={`whitespace-pre-wrap rounded-lg px-3 py-2 text-sm ${m.who === "me" ? "bg-primary text-primary-foreground" : "bg-muted text-foreground"}`}>
                    <span className="sr-only">{m.who === "me" ? "You: " : "Assistant: "}</span>
                    {m.text}
                  </p>
                  {m.choices && (
                    <div className="mt-2 flex flex-wrap gap-2">
                      {m.choices.map((c) => (
                        <button key={c.label} type="button" disabled={pending} onClick={() => send(c.text)} className="min-h-11 rounded-full border border-border px-4 text-sm font-medium hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-45">
                          {c.label}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              ))}
              {pending && <p className="self-start text-sm text-muted-foreground">Thinking…</p>}
              <div ref={end} />
            </div>
            <form
              className="sticky bottom-0 flex items-end gap-2 border-t border-border bg-card p-3"
              onSubmit={(e) => {
                e.preventDefault();
                send(draft);
              }}
            >
              <textarea
                aria-label="Your question"
                maxLength={500}
                rows={2}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    send(draft);
                  }
                }}
                className="min-h-11 flex-1 resize-none rounded-md border border-input bg-background px-3 py-2 text-base focus-visible:outline-2 focus-visible:outline-ring"
              />
              <button type="submit" disabled={pending || !draft.trim()} className="min-h-11 rounded-full bg-primary px-5 font-semibold text-primary-foreground hover:bg-primary-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:opacity-45">
                Send
              </button>
            </form>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}
