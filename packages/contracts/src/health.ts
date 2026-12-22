import { z } from "zod";

export const serviceNames = ["api", "preview-proxy", "worker"] as const;
export const serviceNameSchema = z.enum(serviceNames);
export type ServiceName = z.infer<typeof serviceNameSchema>;

export const healthLiveSchema = z.object({
    status: z.literal("ok"),
    service: serviceNameSchema,
    uptimeMs: z.number().int().nonnegative(),
});

export type HealthLiveResponse = z.infer<typeof healthLiveSchema>;

export const dependencyHealthSchema = z.object({
    name: z.string().min(1),
    status: z.enum(["ok", "degraded", "unavailable"]),
    latencyMs: z.number().int().nonnegative().optional(),
});

export const healthReadySchema = z.object({
    status: z.enum(["ok", "unavailable"]),
    service: serviceNameSchema,
    dependencies: z.array(dependencyHealthSchema),
});

export type HealthReadyResponse = z.infer<typeof healthReadySchema>;
