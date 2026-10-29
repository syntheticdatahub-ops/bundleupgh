export type GatewayTenantConfig = {
  secret: string;
  returnUrls: Set<string>;
};

export function getGatewayTenantConfig(): GatewayTenantConfig {
  const returnUrls = new Set(
    (process.env.VANTA_GATEWAY_RETURN_URLS ?? "")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean),
  );

  return {
    secret: process.env.VANTA_GATEWAY_SHARED_SECRET ?? "",
    returnUrls,
  };
}
