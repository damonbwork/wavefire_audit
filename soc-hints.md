# SOC report reading hints

One bullet per hint under a section heading. Start a bullet with [Service organization] to limit it to that organization (matched on part of the name). These are added to the instructions the AI receives when a report is read. Hints saved from the thumbs-down form are kept in the database; use "Download hints as .md" in the app to merge them into this file and commit it.

## general

- Use the report's own numbering exactly as printed.

## cuec

- CUECs are usually a numbered list or a table, often with columns for the control area and the customer's responsibility. They are the controls the customer must perform, not the service organization's controls.
- Read every row of the table, including rows that continue on the next page. Do not stop at the end of a page.
- [Oracle] The Oracle reports list the complementary user entity controls in a table near the end of the description of the system section, running over several pages. Read all of its rows.

## objective

## risk

## control

## test

## opinion

## subservice

- Take subservice organization names only from the description of the system (the section titled Subservice Organizations and the heading of the complementary subservice organization controls table). The opinion letter and the management assertion only say that "a subservice organization" is used; they are not a source of names. Use the name of the company, not the type of service, and list each company once.
- [Oracle] The Oracle Fusion FAaaS report names one subservice organization, Oracle Cloud Infrastructure, carved out, providing cloud hosting. Do not add a second entry for the hosting services mentioned in the opinion letter.
