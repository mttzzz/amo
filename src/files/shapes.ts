import { z } from 'zod'

/* WHAT DRIVE ANSWERS. Only what somebody relies on is required; unknown keys pass through as they are. */

/** A uuid as it is given. Drive takes capitals, the API does not: there they name no file, in silence. */
export const uuidShape = z.guid().toLowerCase()

const seconds = z.int()
const href = z.looseObject({ href: z.string().min(1) })
/** Who did it: `internal` a person of the account, `external` a client of a chat, `bot` a robot. */
const author = z.looseObject({ id: z.int(), type: z.string() })
const metadata = z.looseObject({ extension: z.string().optional(), mime_type: z.string().optional() })
const preview = z.looseObject({ download_link: z.string().min(1), width: z.int(), height: z.int() })

export const driveFileShape = z.looseObject({
  uuid: z.string().min(1),
  /** The main version. */
  version_uuid: z.string().min(1),
  /** Without the extension, which is in `metadata`. */
  name: z.string(),
  size: z.int().nonnegative(),
  /** `image`, `video`, `audio`, `document`, `file`. */
  type: z.string().optional(),
  metadata: metadata.nullish(),
  created_at: seconds,
  updated_at: seconds,
  created_by: author.nullish(),
  updated_by: author.nullish(),
  is_trashed: z.boolean(),
  deleted_at: seconds.nullish(),
  has_multiple_versions: z.boolean().optional(),
  /** The upload that made the main version. */
  session_id: z.int().nullish(),
  source_id: z.int().nullish(),
  /** Of an image uploaded with `with_preview`. */
  previews: z.array(preview).nullish(),
  _links: z.looseObject({
    /** The link to the main version: opens without any key as long as the file lives, see `download`. */
    download: href,
    /** To this version even when another becomes the main one. */
    download_version: href.optional(),
  }),
})
export type DriveFile = z.infer<typeof driveFileShape>

export const driveVersionShape = z.looseObject({
  /** Of the version, not of the file. */
  uuid: z.string().min(1),
  file_uuid: z.string().min(1),
  is_main: z.boolean(),
  name: z.string(),
  size: z.int().nonnegative(),
  metadata: metadata.nullish(),
  created_at: seconds,
  created_by: author.nullish(),
  previews: z.array(preview).nullish(),
  _links: z.looseObject({ download: href }),
})
export type DriveVersion = z.infer<typeof driveVersionShape>

export const spaceShape = z.object({
  /** Bytes the plan and what was bought give. */
  limit: z.int().nonnegative(),
  /** Bytes of the files that are not in the bin. */
  used: z.int().nonnegative(),
})
export type Space = z.infer<typeof spaceShape>
