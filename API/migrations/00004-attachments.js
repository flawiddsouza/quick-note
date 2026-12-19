// Attachments: images and videos in notes, encrypted on the device and stored in B2.
// docs/attachments/format.md is the contract for every table here.
export async function up(sql) {
    // null means attachments are off for the account. The operator sets it with npm run attachments
    await sql`ALTER TABLE users ADD COLUMN attachments_limit_bytes bigint`

    // the ids a note uses, in its title or content. No attachment exists before this column
    await sql`ALTER TABLE notes ADD COLUMN attachments text[] NOT NULL DEFAULT '{}'`

    await sql`
        CREATE TABLE attachments (
            user_id integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            id text NOT NULL,
            upload_id bigserial NOT NULL,
            parts integer NOT NULL,
            size bigint NOT NULL,
            state text NOT NULL CHECK (state IN ('reserved', 'stored', 'deleting')),
            updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
            unused_since timestamptz,
            PRIMARY KEY(user_id, id)
        )
    `

    await sql`
        CREATE TABLE attachment_parts (
            user_id integer NOT NULL,
            id text NOT NULL,
            n integer NOT NULL,
            size integer NOT NULL,
            received boolean NOT NULL DEFAULT false,
            PRIMARY KEY(user_id, id, n),
            FOREIGN KEY(user_id, id) REFERENCES attachments(user_id, id) ON DELETE CASCADE
        )
    `

    // operator settings such as the B2 bucket, set with npm run settings
    await sql`
        CREATE TABLE settings (
            key text PRIMARY KEY,
            value text NOT NULL
        )
    `
}

export async function down(sql) {
    await sql`DROP TABLE settings`
    await sql`DROP TABLE attachment_parts`
    await sql`DROP TABLE attachments`
    await sql`ALTER TABLE notes DROP COLUMN attachments`
    await sql`ALTER TABLE users DROP COLUMN attachments_limit_bytes`
}
