# CSV export of widgets

Users can export all widgets as a CSV file.

- `GET /widgets/export` returns every widget as text/csv with a header row.
- The widget list in the UI has an Export button that downloads the file.
- The endpoint is documented in the README.
- Release is a normal merge and deploy followed by a manual smoke test.
