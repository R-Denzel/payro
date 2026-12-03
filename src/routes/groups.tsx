import { createFileRoute, Outlet } from "@tanstack/react-router";

// Layout route: renders /groups (index) or /groups/$id as a child.
export const Route = createFileRoute("/groups")({
  component: () => <Outlet />,
});
