import { PortSchema, ServiceNameSchema } from '@impz/api';
import * as z from 'zod';

// The port of each service that has an address of its own, by service name.
export const ServicePortsSchema = z.record(ServiceNameSchema, PortSchema).readonly();

export type ServicePorts = z.infer<typeof ServicePortsSchema>;

export function parseServicePorts(json: string): ServicePorts {
  return ServicePortsSchema.parse(JSON.parse(json));
}
