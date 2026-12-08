import { createContext, useContext, type ReactNode } from "react";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Drawer, DrawerContent, DrawerFooter, DrawerHeader, DrawerTitle } from "@/components/ui/drawer";
import { useIsMobile } from "@/hooks/use-mobile";

const InDrawer = createContext(false);

/**
 * The shadcn "responsive dialog" pattern: a stock Dialog on tablets and desktops, a stock bottom Drawer on phones.
 * `className` applies to the desktop DialogContent (e.g. a wider max width).
 */
export function ResponsiveDialog({
  open,
  onClose,
  title,
  className,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  className?: string;
  children: ReactNode;
}) {
  const isMobile = useIsMobile();
  const onOpenChange = (o: boolean) => {
    if (!o) onClose();
  };

  if (isMobile) {
    return (
      <InDrawer.Provider value>
        <Drawer open={open} onOpenChange={onOpenChange} showSwipeHandle>
          <DrawerContent>
            <DrawerHeader>
              <DrawerTitle>{title}</DrawerTitle>
            </DrawerHeader>
            <div className="min-h-0 overflow-y-auto p-4 pb-[max(1rem,env(safe-area-inset-bottom))]">{children}</div>
          </DrawerContent>
        </Drawer>
      </InDrawer.Provider>
    );
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className={className}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        {children}
      </DialogContent>
    </Dialog>
  );
}

/** The action row: DialogFooter in a dialog, DrawerFooter (full-width buttons) in a drawer. */
export function ResponsiveDialogFooter({ children }: { children: ReactNode }) {
  return useContext(InDrawer) ? <DrawerFooter className="px-0 pb-0">{children}</DrawerFooter> : <DialogFooter>{children}</DialogFooter>;
}
