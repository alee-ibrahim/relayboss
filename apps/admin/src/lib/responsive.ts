/**
 * Class names for small screens, shared by the pages.
 *
 * Wide tables scroll sideways below `lg` (inside the stock table container) and keep their first column pinned so
 * each row stays identifiable; on desktop the column is a normal cell again.
 */
export const stickyCol = "max-lg:sticky max-lg:left-0 max-lg:z-10 max-lg:border-r max-lg:bg-card";

/** Same as `stickyCol` for tables placed straight on the page rather than in a card. */
export const stickyColPage = "max-lg:sticky max-lg:left-0 max-lg:z-10 max-lg:border-r max-lg:bg-background";

/** A CardHeader whose title, description and actions stack on phones instead of sharing one cramped row. */
export const cardHeaderStack = "max-sm:flex max-sm:flex-col";

/** The CardAction inside a `cardHeaderStack` header: buttons wrap under the description on phones. */
export const cardActionStack = "flex flex-wrap gap-2 max-sm:mt-2";

/** A page intro line with a primary button: side by side from `sm`, stacked on phones. */
export const pageIntro = "flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between";
