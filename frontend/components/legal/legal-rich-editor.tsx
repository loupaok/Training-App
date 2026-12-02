"use client";

import { useEffect, useRef } from "react";
import { Bold, Heading2, Italic, Link2, List, ListOrdered } from "lucide-react";
import { Button } from "@/components/ui/button";

export function LegalRichEditor({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const editor = useRef<HTMLDivElement>(null);
  useEffect(() => { if (editor.current && editor.current.innerHTML !== value) editor.current.innerHTML = value; }, [value]);
  const command = (name: string, argument?: string) => { editor.current?.focus(); document.execCommand(name, false, argument); onChange(editor.current?.innerHTML || ""); };
  const addLink = () => { const href = window.prompt("Σύνδεσμος (https:// ή mailto:)"); if (href) command("createLink", href); };
  const controls = [
    ["bold", undefined, Bold, "Έντονα"], ["italic", undefined, Italic, "Πλάγια"], ["formatBlock", "h2", Heading2, "Τίτλος"],
    ["insertUnorderedList", undefined, List, "Λίστα"], ["insertOrderedList", undefined, ListOrdered, "Αριθμημένη λίστα"],
  ] as const;
  return <div className="overflow-hidden rounded-xl border border-input bg-card"><div className="flex flex-wrap gap-1 border-b border-border bg-muted/40 p-2">{controls.map(([name, argument, Icon, label]) => <Button key={label} type="button" variant="ghost" size="icon-sm" title={label} aria-label={label} className="rounded-lg" onMouseDown={(event) => event.preventDefault()} onClick={() => command(name, argument)}><Icon className="size-4" /></Button>)}<Button type="button" variant="ghost" size="icon-sm" title="Σύνδεσμος" aria-label="Σύνδεσμος" className="rounded-lg" onMouseDown={(event) => event.preventDefault()} onClick={addLink}><Link2 className="size-4" /></Button></div><div ref={editor} contentEditable suppressContentEditableWarning role="textbox" aria-multiline="true" onInput={(event) => onChange(event.currentTarget.innerHTML)} className="min-h-[420px] px-4 py-3 text-sm leading-7 outline-none [&_a]:text-primary [&_a]:underline [&_h2]:mt-5 [&_h2]:text-xl [&_h2]:font-extrabold [&_ol]:my-3 [&_ol]:list-decimal [&_ol]:pl-6 [&_p]:my-3 [&_ul]:my-3 [&_ul]:list-disc [&_ul]:pl-6" /></div>;
}
