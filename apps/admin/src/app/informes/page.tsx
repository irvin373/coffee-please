import { APP_TIMEZONE } from "@coffee-please/domain";
import { AdminReporting } from "../../components/admin-reporting";

export const dynamic = "force-dynamic";

export default function ReportsPage() {
  const local = new Intl.DateTimeFormat("en", {
    timeZone: APP_TIMEZONE, year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(Date.now());
  const datePart = (type: string) => local.find((part) => part.type === type)?.value;
  const through = [datePart("year"), datePart("month"), datePart("day")].join("-");
  const from = new Date(Date.parse(through + "T00:00:00Z") - 6 * 86_400_000)
    .toISOString().slice(0, 10);
  return <AdminReporting initialRange={{ from, through }} />;
}
