// Security headers for everything we serve. Vercel serves public/ itself,
// without passing through Express, so vercel.json has to list these too. A test
// keeps the two identical. The policy has no 'unsafe-inline': the page has no
// inline scripts or style attributes, and a test keeps it that way.
export const SECURITY_HEADERS = [
  { key: "Content-Security-Policy", value: "default-src 'self'; script-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
]
