import { cn } from "@/lib/utils";

export function AppCopyright({ className }: { className?: string }) {
  return <p className={cn(className)}>© Copyright {new Date().getFullYear()} SP Team | Developed by <a href="https://lkouros.com/" target="_blank" rel="noopener noreferrer" className="hover:underline">LOUKAS KOUROS</a></p>;
}
