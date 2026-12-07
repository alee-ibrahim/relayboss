import { NavLink, Navigate, Route, Routes } from "react-router";
import logoUrl from "@/assets/icon.svg";
import { buttonVariants } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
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
  return (
    <div className="flex min-h-svh flex-col">
      <header className="flex flex-wrap items-center gap-1 px-4 py-2">
        <span className="mr-4 flex items-center gap-2 font-semibold">
          <img src={logoUrl} alt="" className="size-6" />
          RelayBoss
        </span>
        {NAV.map((n) => (
          <NavLink
            key={n.to}
            to={n.to}
            className={({ isActive }) => buttonVariants({ variant: isActive ? "secondary" : "ghost", size: "sm" })}
          >
            {n.label}
          </NavLink>
        ))}
      </header>
      <Separator />
      <main className="flex-1 p-4">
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
