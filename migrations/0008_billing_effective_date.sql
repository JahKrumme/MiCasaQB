-- Adds a second, distinct date concept to billing_profiles: "known active
-- since" evidence-derived date, separate from the real historical
-- move_in_date. See src/lib/billingCalculator.ts's calculateBillableDays()
-- for how this is used — an established daily-rate resident whose true
-- move-in day was never recorded (and must never be fabricated) can still
-- be billed a full upcoming month once billing_effective_date proves they
-- were already active before that period starts. move_in_date remains the
-- only field ever used to prorate a genuinely partial month; this column
-- never substitutes for it when real day-level precision is required.
ALTER TABLE billing_profiles ADD COLUMN billing_effective_date TEXT;
