/** An unsigned token as the API would shape it, for tests. */
export function signedToken(name: string, exp = 4_000_000_000): string {
  const part = (value: unknown) =>
    btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(value))))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
  return `${part({ alg: "HS256" })}.${part({ sub: "7", name, exp })}.x`;
}
