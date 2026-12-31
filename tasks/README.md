# Tasks

Keep a shared to-do list across your Nodi devices. Open **Today** to see what’s due today and what’s overdue, or **All** to see everything.

Type a title and press Enter to add a task. Keep typing to add more. Tasks added in **Today** are due today. Select a task to edit its title, list, date, time or notes. Save or switch tasks to keep your edits. Cancel discards them.

- Use **+** next to **Lists** to create a list. Rename or delete it from its menu. Deleting a list leaves its tasks in **All**.
- Drag tasks or lists to reorder them, or focus a row and press Alt+Up or Alt+Down. Drag a task onto a list to move it there.
- Expand **Completed** below a list to review or clear its finished tasks. The **Completed** view covers every list. Use **Undo** after deleting or clearing to restore the items.

## Reminders

Reminders work even after you close Tasks. When your device wakes up or Nodi starts again, it sends missed reminders for unfinished tasks. Select a reminder to open Tasks.

Reminders use the time zone of the browser where you set the date or time. Without a time, a task gets a reminder at 09:00 on its due date and becomes overdue the next day. Only future reminders are scheduled. For example, adding a task in **Today** after 09:00 won’t trigger a reminder.

## Sync and storage

Tasks needs no permissions. Each list and task has its own key in `nodi.data`. A task’s reminder time syncs with it. Each device keeps its last check in `nodi.local` and sets one timer for the next reminder. Each browser shows the same reminder only once, even if several devices send it.

Moving an item changes only its record. Edits from other devices appear as they arrive. Fields you’re editing keep your input.

Tasks allows 4,000 live keys and 4 MiB in total, with up to 256 KiB per item. Clear finished tasks from **Completed** to free space. Deleted keys count toward a separate limit of 8,000 records for 90 days. The window can count only the deletions it has seen.

## Build

No build step or third-party dependencies are required. Package from the repository root with `nodi plugin pack tasks -o nodihq-tasks.zip`.
