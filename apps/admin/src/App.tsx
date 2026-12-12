import { Fragment } from "react";
import { Link, Navigate, Route, Routes, useLocation } from "react-router";
import { AppSidebar, isActivePath, NAV_GROUPS } from "@/components/app-sidebar";
import { PageHeader } from "@/components/page-header";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@/components/ui/breadcrumb";
import { Separator } from "@/components/ui/separator";
import { SidebarInset, SidebarProvider, SidebarTrigger } from "@/components/ui/sidebar";
import { TooltipProvider } from "@/components/ui/tooltip";
import { AgentsPage } from "@/pages/Agents";
import { AnalyticsPage } from "@/pages/Analytics";
import { AppDetailPage } from "@/pages/AppDetail";
import { AppsPage } from "@/pages/Apps";
import { ContactDetailPage } from "@/pages/ContactDetail";
import { ContactsPage } from "@/pages/Contacts";
import { CostRatesPage } from "@/pages/CostRates";
import { CostsPage } from "@/pages/Costs";
import { MessageDetailPage } from "@/pages/MessageDetail";
import { MessagesPage } from "@/pages/Messages";
import { OptOutsPage } from "@/pages/OptOuts";
import { OverviewPage } from "@/pages/Overview";
import { SendersPage } from "@/pages/Senders";
import { WhatsAppPage } from "@/pages/WhatsApp";

const NAV = NAV_GROUPS.flatMap((g) => g.items);

/** "RelayBoss / Messages / msg_01…" for the header. */
function Crumbs() {
  const { pathname } = useLocation();
  const section = NAV.find((n) => n.to !== "/" && isActivePath(n.to, pathname)) ?? NAV[0]!;
  const rest = pathname.slice(section.to.length).split("/").filter(Boolean);
  const trail = [{ label: section.label, to: section.to }, ...rest.map((r) => ({ label: decodeURIComponent(r), to: "" }))];

  return (
    <Breadcrumb className="min-w-0">
      <BreadcrumbList className="flex-nowrap">
        <BreadcrumbItem className="hidden md:inline-flex">
          <BreadcrumbLink render={<Link to="/" />}>RelayBoss</BreadcrumbLink>
        </BreadcrumbItem>
        {trail.map((c, i) => (
          <Fragment key={i}>
            <BreadcrumbSeparator className={i === 0 ? "hidden md:block" : undefined} />
            <BreadcrumbItem className="min-w-0">
              {i === trail.length - 1 ? (
                <BreadcrumbPage className="truncate">{c.label}</BreadcrumbPage>
              ) : (
                <BreadcrumbLink render={<Link to={c.to} />}>{c.label}</BreadcrumbLink>
              )}
            </BreadcrumbItem>
          </Fragment>
        ))}
      </BreadcrumbList>
    </Breadcrumb>
  );
}

export function App() {
  return (
    <TooltipProvider>
      <SidebarProvider>
        <AppSidebar />
        <SidebarInset className="min-w-0">
          <header className="sticky top-0 z-30 flex h-14 shrink-0 items-center gap-2 border-b bg-background/95 pt-[env(safe-area-inset-top)] pr-[max(1rem,env(safe-area-inset-right))] pl-[max(1rem,env(safe-area-inset-left))] backdrop-blur supports-[backdrop-filter]:bg-background/80">
            <SidebarTrigger className="-ml-1" aria-label="Toggle menu" />
            <Separator orientation="vertical" className="mr-2 data-[orientation=vertical]:h-4" />
            <Crumbs />
          </header>
          <div className="mx-auto flex w-full max-w-[1400px] min-w-0 flex-1 flex-col gap-6 px-4 py-6 pr-[max(1rem,env(safe-area-inset-right))] pb-[max(1.5rem,env(safe-area-inset-bottom))] pl-[max(1rem,env(safe-area-inset-left))] md:px-6 lg:px-8 lg:py-8">
            <Routes>
              <Route path="/" element={<OverviewPage />} />
              <Route path="/messages" element={<MessagesPage />} />
              <Route path="/messages/:id" element={<MessageDetailPage />} />
              <Route path="/analytics" element={<AnalyticsPage />} />
              <Route path="/costs" element={<CostsPage />} />
              <Route path="/cost-rates" element={<CostRatesPage />} />
              <Route path="/apps" element={<AppsPage />} />
              <Route path="/apps/:id" element={<AppDetailPage />} />
              <Route path="/senders" element={<SendersPage />} />
              <Route path="/opt-outs" element={<OptOutsPage />} />
              <Route path="/contacts" element={<ContactsPage />} />
              <Route path="/contacts/:id" element={<ContactDetailPage />} />
              <Route path="/agents" element={<AgentsPage />} />
              <Route
                path="/whatsapp"
                element={
                  <>
                    <PageHeader title="WhatsApp" description="Connection to the WhatsApp provider, and what happens while it is down." />
                    <WhatsAppPage />
                  </>
                }
              />
              <Route path="*" element={<Navigate to="/" replace />} />
            </Routes>
          </div>
        </SidebarInset>
      </SidebarProvider>
    </TooltipProvider>
  );
}
