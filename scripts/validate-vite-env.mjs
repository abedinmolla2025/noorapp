const required = [
  "VITE_SUPABASE_URL",
  "VITE_SUPABASE_PUBLISHABLE_KEY",
];

const missing = required.filter((name) => {
  const value = process.env[name];
  return typeof value !== "string" || value.trim().length === 0;
});

if (missing.length > 0) {
  console.error(`Build blocked: required Vite environment variable(s) are missing or empty: ${missing.join(", ")}.`);
  process.exit(1);
}

console.log("Required Vite build variables are present.");
