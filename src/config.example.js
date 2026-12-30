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
    liveCheckOnEntry: true
  },
  notifications: {
    enabled: false,
    url: "",
    message: "ALERTA: {{monitor.name}} cambio de {{previousStatus}} a {{monitor.status}}. URL: {{monitor.url}}"
  },
  monitors: [
    {
      id: "api",
      name: "Example API",
      description: "Replace this with your service",
      url: "https://example.com/health"
    }
  ]
};

export default config;
