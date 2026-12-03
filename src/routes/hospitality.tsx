import { createFileRoute, Outlet } from "@tanstack/react-router";
import { HospitalityShell } from "@/components/hospitality/Shell";
import { requireHospitalityUser } from "@/lib/hospitality";

export const Route = createFileRoute("/hospitality")({
  ssr: false,
  beforeLoad: requireHospitalityUser,
  component: () => (
    <HospitalityShell>
      <Outlet />
    </HospitalityShell>
  ),
});
