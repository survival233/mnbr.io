# Customs policies

What MNBR charges for customs, and what it tells people. Edit these files; no other code
needs to change.

- `everywhere.ts` applies to every country.
- A country with its own rules gets a file like `ghana.ts`, holding only what differs, and a
  line in `index.ts` under its two-letter code.

## The rule
| Order | What happens |
|---|---|
| Inside one country, or one customs union such as the EU | No customs at all |
| A personal amount | No customs charge in the price |
| More than that, into a country with `commercialRates` | An estimate is added to the price |
| More than that, anywhere else | Declined. The shopper is offered the personal limit |

"Personal amount" is MNBR's own limit, not a legal one. **It doesn't mean the goods are free
of customs.** Many countries give travelers relief only for their own things, not for things
they carry for someone else:

- US: [19 CFR 148.33(e)](https://www.law.cornell.edu/cfr/text/19/148.33)
- Germany: [travelers' allowances](https://www.zoll.de/EN/Private-individuals/Travel/Entering-Germany/Duties-and-taxes/Travellers-allowances/travellers-allowances.html)
- Ghana: [passengers' obligations](https://gra.gov.gh/customs/passengers-obligations-at-customs/)

So the messages say customs isn't included, never that none is due. Keep that when editing.
Have a customs lawyer check a country's file before real money is used there.
