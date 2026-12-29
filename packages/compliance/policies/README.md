# Customs policies

How much of an item MNBR carries across a border. Edit these files; no other code needs to
change.

- `everywhere.ts` applies to every country.
- A country with its own limits gets its own file, holding only what differs, and a line in
  `index.ts` under its two-letter code. For example, `ghana.ts` and `GH: ghana`:

  ```ts
  export const ghana: Partial<CustomsPolicy> = {
    personalLimit: { ...everywhere.personalLimit, electronics: 1 },
  };
  ```

## The rule
**MNBR never charges customs.** The traveler is responsible for it, and both people are told
so before they agree. A traveler who expects a charge has to make sure their fee covers it.

| Order | What happens |
|---|---|
| Inside one country, or one customs union such as the EU | No customs at all |
| A personal amount | Accepted. Both people are told that customs isn't included |
| More than that | Declined. The shopper is offered the personal limit |

"Personal amount" is MNBR's own limit, not a legal one. **It doesn't mean the goods are free
of customs.** Legal limits are mostly about value, and count everything the traveler carries.
Many countries give relief only for a traveler's own things, not for things they carry for
someone else:

- US: [19 CFR 148.33(e)](https://www.law.cornell.edu/cfr/text/19/148.33)
- Germany: [travelers' allowances](https://www.zoll.de/EN/Private-individuals/Travel/Entering-Germany/Duties-and-taxes/Travellers-allowances/travellers-allowances.html)
- UK: [bringing goods in for personal use](https://www.gov.uk/bringing-goods-into-uk-personal-use/arriving-in-Great-Britain)
- Ghana: [passengers' obligations](https://gra.gov.gh/customs/passengers-obligations-at-customs/)

So the messages say customs isn't included, never that none is due. Keep that when editing.
Have a customs lawyer check a country's file before real money is used there.
