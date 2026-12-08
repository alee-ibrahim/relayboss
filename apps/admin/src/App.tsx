import { MenuIcon } from "lucide-react";
import { useState } from "react";
import { NavLink, Navigate, Route, Routes, useLocation } from "react-router";
import logoUrl from "@/assets/icon.svg";
import { Button, buttonVariants } from "@/components/ui/button";
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { AgentsPage } from "@/pages/Agents";
import { AnalyticsPage } from "@/pages/Analytics";
import { AppsPage } from "@/pages/Apps";
import { MessageDetailPage } from "@/pages/MessageDetail";
import { MessagesPage } from "@/pages/Messages";
import { OptOutsPage } from "@/pages/OptOuts";
import { TemplatesPage } from "@/pages/Templates";
import { WhatsAppPage } from "@/pages/WhatsApp";

const NAV = [
  { to: "/messages", label: "Messages" },
  { to: "/analytics", label: "Analytics" },
  { to: "/templates", label: "Templates" },
  { to: "/apps", label: "Apps & keys" },
  { to: "/opt-outs", label: "Opt-outs" },
  { to: "/agents", label: "Agents & audit" },
  { to: "/whatsapp", label: "WhatsApp" },
];

export function App() {
  const [menuOpen, setMenuOpen] = useState(false);
  const { pathname } = useLocation();
  const current = NAV.find((n) => pathname.startsWith(n.to));

  return (
    <div className="flex min-h-svh flex-col">
      <header className="sticky top-0 z-40 flex items-center gap-1 border-b bg-background py-2 pt-[max(0.5rem,env(safe-area-inset-top))] pr-[max(1rem,env(safe-area-inset-right))] pl-[max(1rem,env(safe-area-inset-left))]">
        {/* Below lg the links do not fit on one line: they move into a sheet behind a menu button. */}
        <Sheet open={menuOpen} onOpenChange={setMenuOpen}>
          <SheetTrigger render={<Button variant="ghost" size="icon" className="-ml-2 lg:hidden" aria-label="Open menu" />}>
            <MenuIcon />
          </SheetTrigger>
          <SheetContent side="left" className="pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]">
            <SheetHeader>
              <SheetTitle className="flex items-center gap-2">
                <img src={logoUrl} alt="" className="size-6" />
                RelayBoss
              </SheetTitle>
            </SheetHeader>
            <nav className="flex flex-col gap-1 px-2">
              {NAV.map((n) => (
                <NavLink
                  key={n.to}
                  to={n.to}
                  onClick={() => setMenuOpen(false)}
                  className={({ isActive }) =>
                    buttonVariants({ variant: isActive ? "secondary" : "ghost", size: "lg", className: "h-11 justify-start text-base" })
                  }
                >
                  {n.label}
                </NavLink>
              ))}
            </nav>
          </SheetContent>
        </Sheet>
        <span className="mr-4 flex items-center gap-2 font-semibold">
          <img src={logoUrl} alt="" className="size-6" />
          RelayBoss
        </span>
        {current && <span className="truncate text-muted-foreground lg:hidden">{current.label}</span>}
        <nav className="hidden flex-wrap items-center gap-1 lg:flex">
          {NAV.map((n) => (
            <NavLink
              key={n.to}
              to={n.to}
              className={({ isActive }) => buttonVariants({ variant: isActive ? "secondary" : "ghost", size: "sm" })}
            >
              {n.label}
            </NavLink>
          ))}
        </nav>
      </header>
      <main className="min-w-0 flex-1 p-4 pr-[max(1rem,env(safe-area-inset-right))] pb-[max(1rem,env(safe-area-inset-bottom))] pl-[max(1rem,env(safe-area-inset-left))]">
        <Routes>
          <Route path="/" element={<Navigate to="/messages" replace />} />
          <Route path="/messages" element={<MessagesPage />} />
          <Route path="/messages/:id" element={<MessageDetailPage />} />
          <Route path="/analytics" element={<AnalyticsPage />} />
          <Route path="/templates" element={<TemplatesPage />} />
          <Route path="/apps" element={<AppsPage />} />
          <Route path="/opt-outs" element={<OptOutsPage />} />
          <Route path="/agents" element={<AgentsPage />} />
          <Route path="/whatsapp" element={<WhatsAppPage />} />
          <Route path="*" element={<Navigate to="/messages" replace />} />
        </Routes>
      </main>
    </div>
  );
}
