import * as z from 'zod';

const PublishedFileSchema = z.object({ id: z.string(), isStream: z.boolean() });

export const FetchPublicationSchema = z.object({ fetchPublication: z.array(PublishedFileSchema) });
