# Backups

A file is backed up when Mochimono records one recoverable copy of the original in Cloud, on a backup drive, or on a Friend Drive. A source folder is not itself a backup. A remembered drive still counts when offline. Encrypted copies count after their recovery key has been saved. Squished renditions are separate from backups.

- Turn backup on for a folder to sync it automatically. Sync publishes paths in batches and uploads originals only when there is no recorded backup for their content hash.
- To make a copy on a specific drive, choose **Update** on that drive. Mochimono skips verified originals already on the destination. **Disconnect** keeps the drive’s files and backup records; **Forget location** removes the records without erasing the drive.
- **Verify** checks the contents of a drive. **Free up space on this PC** checks the source and a reachable backup against their content hash before moving the source to the OS Trash. An offline record alone cannot authorize that action.
