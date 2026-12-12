import { useQuery } from "@tanstack/react-query";
import {
  BarChart3Icon,
  BotIcon,
  ChevronsUpDownIcon,
  CoinsIcon,
  ContactRoundIcon,
  InboxIcon,
  KeyRoundIcon,
  LayoutDashboardIcon,
  LogOutIcon,
  MessageCircleIcon,
  SendIcon,
  ShieldOffIcon,
  WalletIcon,
  type LucideIcon,
} from "lucide-react";
import { NavLink, useLocation } from "react-router";
import logoUrl from "@/assets/icon.svg";
import { TONE } from "@/components/status-badge";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarRail,
  useSidebar,
} from "@/components/ui/sidebar";
import { api, unwrap } from "@/lib/api";
import { useCurrentUser } from "@/lib/current-user";

export interface NavItem {
  to: string;
  label: string;
  icon: LucideIcon;
}

export const NAV_GROUPS: Array<{ label: string; items: NavItem[] }> = [
  {
    label: "Monitor",
    items: [
      { to: "/", label: "Overview", icon: LayoutDashboardIcon },
      { to: "/messages", label: "Messages", icon: InboxIcon },
      { to: "/analytics", label: "Analytics", icon: BarChart3Icon },
      { to: "/costs", label: "Costs", icon: WalletIcon },
    ],
  },
  {
    label: "Configure",
    items: [
      { to: "/apps", label: "Apps & keys", icon: KeyRoundIcon },
      { to: "/senders", label: "Senders", icon: SendIcon },
      { to: "/cost-rates", label: "Cost rates", icon: CoinsIcon },
      // Email branding (logo, accent colour, footer) settings will go here.
    ],
  },
  {
    label: "Channels",
    items: [
      { to: "/whatsapp", label: "WhatsApp", icon: MessageCircleIcon },
      { to: "/contacts", label: "Contacts", icon: ContactRoundIcon },
      { to: "/opt-outs", label: "Opt-outs", icon: ShieldOffIcon },
    ],
  },
  {
    label: "Access",
    items: [{ to: "/agents", label: "Agents & audit", icon: BotIcon }],
  },
];

export function isActivePath(to: string, pathname: string) {
  return to === "/" ? pathname === "/" : pathname === to || pathname.startsWith(`${to}/`);
}

function initials(name: string) {
  return (
    name
      .split(/[\s@.]+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((p) => p[0]!.toUpperCase())
      .join("") || "A"
  );
}

function WhatsAppStatus() {
  const { setOpenMobile } = useSidebar();
  const status = useQuery({
    queryKey: ["whatsapp-status"],
    queryFn: async () => unwrap(await api.whatsapp.status.$get()),
    refetchInterval: 30_000,
  });
  const connected = status.data?.connected;
  const label = status.isPending ? "checking" : connected ? "connected" : "offline";

  return (
    <SidebarMenuButton
      render={<NavLink to="/whatsapp" onClick={() => setOpenMobile(false)} />}
      tooltip={`WhatsApp ${label}`}
    >
      <MessageCircleIcon className={connected ? "text-emerald-600 dark:text-emerald-400" : status.isPending ? undefined : "text-destructive"} />
      <span>WhatsApp</span>
      <Badge
        variant={status.isPending || connected ? "secondary" : "destructive"}
        className={`ml-auto ${connected ? TONE.success : status.isPending ? TONE.muted : ""}`}
      >
        {label}
      </Badge>
    </SidebarMenuButton>
  );
}

function UserMenu() {
  const user = useCurrentUser();
  const name = user?.name ?? "Local admin";
  const sub = user ? (user.email ?? "") : "Sign-in disabled";
  const avatar = (
    <Avatar className="size-8 rounded-lg">
      <AvatarFallback className="rounded-lg">{initials(name)}</AvatarFallback>
    </Avatar>
  );
  const text = (
    <div className="grid flex-1 text-left text-sm leading-tight">
      <span className="truncate font-medium">{name}</span>
      <span className="truncate text-xs text-muted-foreground">{sub}</span>
    </div>
  );

  if (!user?.signOut) {
    return (
      <SidebarMenuButton size="lg" tooltip={name} render={<div />}>
        {avatar}
        {text}
      </SidebarMenuButton>
    );
  }
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<SidebarMenuButton size="lg" className="data-popup-open:bg-sidebar-accent" />}>
        {avatar}
        {text}
        <ChevronsUpDownIcon className="ml-auto size-4" />
      </DropdownMenuTrigger>
      <DropdownMenuContent side="right" align="end" className="min-w-56">
        <DropdownMenuLabel className="truncate">{user.email ?? name}</DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuItem onClick={user.signOut}>
          <LogOutIcon />
          Sign out
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function AppSidebar() {
  const { pathname } = useLocation();
  const { setOpenMobile } = useSidebar();

  return (
    <Sidebar collapsible="icon">
      <SidebarHeader>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton size="lg" render={<NavLink to="/" onClick={() => setOpenMobile(false)} />} tooltip="RelayBoss">
              <img src={logoUrl} alt="" className="size-8 shrink-0" />
              <div className="grid flex-1 text-left text-sm leading-tight">
                <span className="truncate font-semibold">RelayBoss</span>
                <span className="truncate text-xs text-muted-foreground">WhatsApp · SMS · Email</span>
              </div>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarHeader>
      <SidebarContent>
        {NAV_GROUPS.map((g) => (
          <SidebarGroup key={g.label}>
            <SidebarGroupLabel>{g.label}</SidebarGroupLabel>
            <SidebarMenu>
              {g.items.map((n) => (
                <SidebarMenuItem key={n.to}>
                  <SidebarMenuButton
                    isActive={isActivePath(n.to, pathname)}
                    tooltip={n.label}
                    className="max-md:h-10"
                    render={<NavLink to={n.to} end={n.to === "/"} onClick={() => setOpenMobile(false)} />}
                  >
                    <n.icon />
                    <span>{n.label}</span>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              ))}
            </SidebarMenu>
          </SidebarGroup>
        ))}
      </SidebarContent>
      <SidebarFooter>
        <SidebarMenu>
          <SidebarMenuItem>
            <WhatsAppStatus />
          </SidebarMenuItem>
          <SidebarMenuItem>
            <UserMenu />
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarFooter>
      <SidebarRail />
    </Sidebar>
  );
}
