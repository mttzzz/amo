import { z } from '#zod'

import { extra, softObject } from '../shapes/soft.ts'

/* WHAT DRIVE ANSWERS. Only what somebody relies on is required; unknown keys pass through as they are. */

/** A uuid as it is given. Drive takes capitals, the API does not: there they name no file, in silence. */
export const uuidShape = z.guid().transform((text) => text.toLowerCase())

const seconds = z.int()
const href = softObject({ href: z.string().min(1) })
/** Who did it: `internal` a person of the account, `external` a client of a chat, `bot` a robot. */
const author = softObject({ id: z.int(), type: z.string() })
const metadata = softObject({ extension: z.string().optional(), mime_type: z.string().optional() })
const preview = softObject({ download_link: z.string().min(1), width: z.int(), height: z.int() })

export const driveFileShape = softObject({
  uuid: z.string().min(1),
  id: extra(z.int()),
  /** The name as it stands in the link for downloading. */
  sanitized_name: extra(z.string()),
  deleted_by: extra(author.nullable()),
  /** The main version. */
  version_uuid: z.string().min(1),
  /** Without the extension, which is in `metadata`. */
  name: z.string(),
  size: z.int().nonnegative(),
  /** `image`, `video`, `audio`, `document`, `file`. */
  type: extra(z.string()),
  metadata: metadata.nullish(),
  created_at: seconds,
  updated_at: seconds,
  created_by: author.nullish(),
  updated_by: author.nullish(),
  is_trashed: z.boolean(),
  deleted_at: seconds.nullish(),
  has_multiple_versions: extra(z.boolean()),
  /** The upload that made the main version. */
  session_id: extra(z.int().nullable()),
  source_id: z.int().nullish(),
  /** Of an image uploaded with `with_preview`. */
  previews: extra(z.array(preview).nullable()),
  _links: softObject({
    /** The link to the main version: opens without any key as long as the file lives, see `download`. */
    download: href,
    /** To this version even when another becomes the main one. */
    download_version: href.optional(),
    self: extra(href),
  }),
})
export type DriveFile = z.infer<typeof driveFileShape>

export const driveVersionShape = softObject({
  /** Of the version, not of the file. */
  uuid: z.string().min(1),
  file_uuid: z.string().min(1),
  is_main: z.boolean(),
  name: z.string(),
  size: z.int().nonnegative(),
  metadata: metadata.nullish(),
  created_at: seconds,
  created_by: author.nullish(),
  updated_at: extra(seconds),
  updated_by: extra(author.nullable()),
  type: extra(z.string()),
  sanitized_name: extra(z.string()),
  source_id: extra(z.int().nullable()),
  previews: extra(z.array(preview).nullable()),
  _links: softObject({ download: href, self: extra(href) }),
})
export type DriveVersion = z.infer<typeof driveVersionShape>

export const spaceShape = z.object({
  /** Bytes the plan and what was bought give. */
  limit: z.int().nonnegative(),
  /** Bytes of the files that are not in the bin. */
  used: z.int().nonnegative(),
})
export type Space = z.infer<typeof spaceShape>
