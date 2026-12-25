import { defineRailway, project, service } from "railway/iac";

export default defineRailway(() => {
  const web = service("web", {
    start: "node server.js",
    healthcheck: "/health",
  });

  return project("audiobook-dialogue-bot-test", { resources: [web] });
});
