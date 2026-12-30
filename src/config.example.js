const config = {
  site: {
    title: "System Status",
    companyName: "Your Company",
    logoUrl: "",
    faviconUrl: "",
    theme: "light",
    colors: {
      operational: "#18794e",
      degraded: "#b45309",
      outage: "#b93838"
    },
    showDescriptions: true,
    showLatency: true,
    showHistory: true
  },
  monitoring: {
    timeoutMs: 5000,
    refreshMs: 30000,
    concurrency: 4,
    maxHealthRequests: 32,
    confirmationDelayMs: 10000,
    failureThreshold: 2,
    recoveryThreshold: 2
  },
  notifications: {
    enabled: false,
    url: "",
    timeZone: "UTC",
    message: "[{{monitor.state}}] {{monitor.name}}: {{previousStatus}} -> {{monitor.status}}\nComprobado: {{monitor.lastChecked}}\nIncidente: {{incident.startedAt}} | Duracion observada: {{incident.durationSeconds}} s\nEvento: {{event.id}}",
    actions: [
      { label: "Ver estado", url: "https://status.example.com/" }
    ]
  },
  monitors: [
    {
      id: "api",
      name: "Example API",
      description: "Replace this with your service",
      url: "https://example.com/health",
      criticality: "critical",
      intervalSeconds: 60,
      expectedStatuses: [200]
    }
  ]
};

export default config;
