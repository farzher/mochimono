# Backups

A file is backed up when Mochimono records one recoverable copy of the original in Cloud, on a backup drive, or on a Friend Drive. A source folder is not itself a backup. A remembered drive still counts when offline. Encrypted copies count after their recovery key has been saved. Squished renditions are separate from backups.

- Select **Back up to** for each Agent folder. Cloud is selected by default. Each selected destination gets its own copy of each original, deduplicated by content hash. Nested folders add destinations; ignore a subfolder in its parent to exclude it from the parent’s backup.
- Cloud manages the catalog and previews even when originals go only to drives. Keep the Agent connected to Cloud. Drive copies stream from the source and are checked against their content hashes. Unfinished copies stay queued for background maintenance.
- Removing a destination stops future copies for that folder without deleting existing copies. Other folders’ selections still apply.
- **Update** on a drive is a separate one-time copy of missing Cloud originals, including folders not assigned to the drive. Mochimono skips verified originals already on the destination. **Disconnect** keeps the drive’s files and backup records; **Forget location** removes the records without erasing the drive.
- **Verify** checks the contents of a drive. **Free up space on this PC** checks the source and a reachable backup against their content hash before moving the source to the OS Trash. An offline record alone cannot authorize that action.
