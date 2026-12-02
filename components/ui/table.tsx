import type { ReactNode } from "react";
import { clsx } from "clsx";

export type Column<T> = {
  key: keyof T & string;
  header: string;
  cell: (row: T) => ReactNode;
};

type DataTableProps<T> = {
  columns: Column<T>[];
  rows: T[];
  empty: string;
  className?: string;
};

// Stacks under 640 px: the header row is visually hidden, each row becomes a card
// and each cell prints its data-label before the value (CSS only, no inline style).
export function DataTable<T>({ columns, rows, empty, className }: DataTableProps<T>) {
  if (rows.length === 0) {
    return (
      <p className="rounded-lg border border-border bg-muted p-6 text-center text-sm text-muted-foreground">
        {empty}
      </p>
    );
  }
  return (
    <table className={clsx("w-full border-collapse text-sm", className)}>
      <thead className="max-sm:sr-only">
        <tr className="border-b border-border text-left text-muted-foreground">
          {columns.map((c) => (
            <th key={c.key} scope="col" className="px-3 py-2 font-medium">
              {c.header}
            </th>
          ))}
        </tr>
      </thead>
      <tbody className="max-sm:block">
        {rows.map((row, i) => (
          <tr
            key={i}
            className="border-b border-border max-sm:mb-3 max-sm:block max-sm:rounded-lg max-sm:border max-sm:bg-card max-sm:p-3"
          >
            {columns.map((c) => (
              <td
                key={c.key}
                data-label={c.header}
                className="min-h-11 px-3 py-2 max-sm:flex max-sm:items-start max-sm:justify-between max-sm:gap-3 max-sm:px-0 max-sm:before:shrink-0 max-sm:before:font-medium max-sm:before:text-muted-foreground max-sm:before:content-[attr(data-label)]"
              >
                {c.cell(row)}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}
