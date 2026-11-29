import { expect } from 'chai'
import {
  electionRegistrationForm,
  DEFAULT_REGISTRATION_FIELDS,
  buildRegistrationTiers,
  missingRequiredFields,
  registrationFieldKind,
  registrationFormFields,
  type RegistrationAnswers,
} from '../../src/voter/registration-fields.js'

const answers: RegistrationAnswers = {
  firstName: 'Ada',
  lastName: 'Lovelace',
  dob: '12/10/1815',
  email: 'ada@example.org',
  phone: '',
  addressLine1: '1 Main St',
  addressLine2: '',
  addressLine3: '',
  party: 'independent',
}

describe('registration fields (@votetorrent/workflows/voter)', () => {
  it('F1: no policy (or no usable row) gives the default form, as a fresh copy', () => {
    const none = registrationFormFields(undefined)
    expect(none).to.deep.equal(DEFAULT_REGISTRATION_FIELDS)
    expect(registrationFormFields([])).to.deep.equal(DEFAULT_REGISTRATION_FIELDS)
    expect(registrationFormFields([{ fieldName: 'x', tier: 'nowhere', requirement: 'required' }])).to.deep.equal(DEFAULT_REGISTRATION_FIELDS)
    none[0]!.required = false
    expect(DEFAULT_REGISTRATION_FIELDS[0]!.required).to.equal(true)
  })

  it('F2: known names map to their inputs whatever the spelling; anything else is custom', () => {
    expect(registrationFieldKind('FirstName')).to.equal('firstName')
    expect(registrationFieldKind('first_name')).to.equal('firstName')
    expect(registrationFieldKind('Date of Birth')).to.equal('dob')
    expect(registrationFieldKind('address-line-2')).to.equal('addressLine2')
    expect(registrationFieldKind('District')).to.equal('district')
    expect(registrationFieldKind('VoterId')).to.equal('custom')
  })

  it('F3: the form is the policy\'s rows, ordered names first and custom fields last by name; a repeated known field keeps the first row', () => {
    const fields = registrationFormFields([
      { fieldName: 'Zeta', tier: 'private', requirement: 'optional' },
      { fieldName: 'party', tier: 'selective', requirement: 'optional' },
      { fieldName: 'Alpha', tier: 'public', requirement: 'required' },
      { fieldName: 'email', tier: 'private', requirement: 'required' },
      { fieldName: 'Email Address', tier: 'public', requirement: 'required' },
      { fieldName: 'lastname', tier: 'public', requirement: 'required' },
    ])
    expect(fields.map(f => [f.fieldName, f.kind, f.tier, f.required])).to.deep.equal([
      ['lastname', 'lastName', 'public', true],
      ['email', 'email', 'private', true],
      ['party', 'party', 'selective', false],
      ['Alpha', 'custom', 'public', true],
      ['Zeta', 'custom', 'private', false],
    ])
  })

  it('F4: the default form places answers as the app always did, leaving out blanks; party is not a default question', () => {
    const tiers = buildRegistrationTiers(DEFAULT_REGISTRATION_FIELDS, answers)
    expect(tiers.public).to.deep.equal({ firstName: 'Ada', lastName: 'Lovelace' })
    expect(tiers.privateDetails).to.deep.equal([
      { name: 'dob', value: '12/10/1815' },
      { name: 'email', value: 'ada@example.org' },
      { name: 'addressLine1', value: '1 Main St' },
    ])
    // A party answer is ignored: the default form does not ask it.
    expect(tiers.selectiveDetails ?? []).to.deep.equal([])
  })

  it('F5: a policy\'s tiers and names win: public known fields go in their columns, other public answers in extraFields', () => {
    const fields = registrationFormFields([
      { fieldName: 'FIRSTNAME', tier: 'public', requirement: 'required' },
      { fieldName: 'District', tier: 'public', requirement: 'required' },
      { fieldName: 'DOB', tier: 'public', requirement: 'required' },
      { fieldName: 'LastName', tier: 'private', requirement: 'required' },
      { fieldName: 'VoterId', tier: 'selective', requirement: 'required' },
    ])
    const tiers = buildRegistrationTiers(fields, { ...answers, district: ' North ', extraFields: { VoterId: 'V-1', Other: 'no' } })
    expect(tiers.public).to.deep.equal({ firstName: 'Ada', district: 'North', extraFields: { DOB: '12/10/1815' } })
    expect(tiers.privateDetails).to.deep.equal([{ name: 'LastName', value: 'Lovelace' }])
    expect(tiers.selectiveDetails).to.deep.equal([{ name: 'VoterId', value: 'V-1' }])
  })

  it('F6: missingRequiredFields lists the required fields left blank (whitespace counts as blank)', () => {
    const fields = registrationFormFields([
      { fieldName: 'phone', tier: 'private', requirement: 'required' },
      { fieldName: 'VoterId', tier: 'selective', requirement: 'required' },
      { fieldName: 'Notes', tier: 'private', requirement: 'optional' },
    ])
    expect(missingRequiredFields(fields, { ...answers, extraFields: { VoterId: '  ' } }).map(f => f.fieldName)).to.deep.equal(['phone', 'VoterId'])
    expect(missingRequiredFields(fields, { ...answers, phone: '555', extraFields: { VoterId: 'V' } })).to.deep.equal([])
  })

  it('electionRegistrationForm says whether the form is the election\'s own or the defaults', () => {
    expect(electionRegistrationForm(undefined).fromPolicy).to.equal(false)
    expect(electionRegistrationForm([]).fromPolicy).to.equal(false)
    // A row with an unknown tier is unusable: the form falls back to the defaults even though the
    // row names a default question.
    const unusable = electionRegistrationForm([{ fieldName: 'firstName', tier: 'secret', requirement: 'required' } as any])
    expect(unusable.fromPolicy).to.equal(false)
    expect(unusable.fields.map(f => f.fieldName)).to.deep.equal(DEFAULT_REGISTRATION_FIELDS.map(f => f.fieldName))
    const own = electionRegistrationForm([{ fieldName: 'firstName', tier: 'public', requirement: 'required' } as any])
    expect(own.fromPolicy).to.equal(true)
    expect(own.fields.map(f => f.fieldName)).to.deep.equal(['firstName'])
  })
})
