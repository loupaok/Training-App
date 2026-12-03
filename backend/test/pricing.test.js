import test from 'node:test'
import assert from 'node:assert/strict'
import { applyDiscountCents, combineDiscounts } from '../src/lib/pricing.js'

test('ποσοστιαία έκπτωση στρογγυλοποιεί σε λεπτά', () => {
  assert.equal(applyDiscountCents(45000, 'percent', 2000), 36000) // -20%
  assert.equal(applyDiscountCents(10033, 'percent', 1000), 9030) // -10%, rounded
})

test('σταθερή έκπτωση αφαιρεί ακριβώς το ποσό', () => {
  assert.equal(applyDiscountCents(45000, 'fixed', 9000), 36000)
})

test('χωρίς προσφορά ή κουπόνι επιστρέφει την αρχική τιμή', () => {
  const result = combineDiscounts(45000, null, null)
  assert.equal(result.finalCents, 45000)
  assert.equal(result.appliedOffer, false)
  assert.equal(result.appliedCoupon, false)
  assert.equal(result.message, null)
})

test('μόνο προσφορά εφαρμόζεται κανονικά', () => {
  const offer = { discountType: 'percent', discountValueCents: 2000, stackWithCoupons: false, name: 'Black Week' }
  const result = combineDiscounts(45000, offer, null)
  assert.equal(result.finalCents, 36000)
  assert.equal(result.appliedOffer, true)
  assert.equal(result.appliedCoupon, false)
})

test('μόνο κουπόνι εφαρμόζεται κανονικά', () => {
  const coupon = { discountType: 'fixed', discountValueCents: 4500, stackWithOffer: false, code: 'WELCOME10' }
  const result = combineDiscounts(45000, null, coupon)
  assert.equal(result.finalCents, 40500)
  assert.equal(result.appliedCoupon, true)
})

test('προσφορά + κουπόνι χωρίς συνδυασμό: κρατάει την καλύτερη τιμή για τον πελάτη', () => {
  // Offer: -90€ (Black Week), Coupon: -45€ (WELCOME10). Neither opts into stacking.
  const offer = { discountType: 'fixed', discountValueCents: 9000, stackWithCoupons: false, name: 'Black Week' }
  const coupon = { discountType: 'fixed', discountValueCents: 4500, stackWithOffer: false, code: 'WELCOME10' }
  const result = combineDiscounts(45000, offer, coupon)
  assert.equal(result.finalCents, 36000) // offer (-90€) beats coupon (-45€)
  assert.equal(result.appliedOffer, true)
  assert.equal(result.appliedCoupon, false)
  assert.match(result.message, /WELCOME10/)
  assert.match(result.message, /Black Week/)
})

test('προσφορά + κουπόνι χωρίς συνδυασμό: το κουπόνι κερδίζει αν είναι καλύτερο', () => {
  const offer = { discountType: 'fixed', discountValueCents: 2000, stackWithCoupons: false, name: 'Μικρή προσφορά' }
  const coupon = { discountType: 'fixed', discountValueCents: 4500, stackWithOffer: false, code: 'WELCOME10' }
  const result = combineDiscounts(45000, offer, coupon)
  assert.equal(result.finalCents, 40500)
  assert.equal(result.appliedOffer, false)
  assert.equal(result.appliedCoupon, true)
})

test('προσφορά + κουπόνι ΜΕ συνδυασμό (και τα δύο stack): προσφορά πρώτα, μετά κουπόνι', () => {
  const offer = { discountType: 'percent', discountValueCents: 2000, stackWithCoupons: true, name: 'Black Week' }
  const coupon = { discountType: 'fixed', discountValueCents: 1000, stackWithOffer: true, code: 'EXTRA10' }
  const result = combineDiscounts(45000, offer, coupon)
  // 450€ -20% = 360€, then -10€ = 350€
  assert.equal(result.finalCents, 35000)
  assert.equal(result.appliedOffer, true)
  assert.equal(result.appliedCoupon, true)
})

test('συνδυασμός απαιτεί ΚΑΙ τα δύο flags: αν μόνο το ένα επιτρέπει stacking, δεν συνδυάζονται', () => {
  const offer = { discountType: 'percent', discountValueCents: 2000, stackWithCoupons: true, name: 'Black Week' }
  const coupon = { discountType: 'fixed', discountValueCents: 1000, stackWithOffer: false, code: 'EXTRA10' }
  const result = combineDiscounts(45000, offer, coupon)
  assert.equal(result.appliedOffer, true)
  assert.equal(result.appliedCoupon, false)
  assert.equal(result.finalCents, 36000) // just the -20% offer
})
