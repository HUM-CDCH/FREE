// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import {render, screen, within} from '@testing-library/react'
import {expect, it} from 'vitest'
import ArticleFieldPreview from './ArticleFieldPreview'

it('shows growing nested text, closes its field, and removes withdrawn previews',()=>{
  const values={parts:[{'unusual.name':'First'}]}
  const preview=(open:(string|number)[][])=>[{capture:'capture',values,open}]
  const view=render(<ArticleFieldPreview fields={preview([['parts'],['parts',0],['parts',0,'unusual.name']])}/>)
  const row=screen.getByText('First').parentElement!
  expect(within(row).getByText('Writing…')).toBeVisible()
  values.parts[0]!['unusual.name']='First line'
  view.rerender(<ArticleFieldPreview fields={preview([['parts'],['parts',0]])}/>)
  expect(within(row).getByText('First line')).toBeVisible()
  expect(within(row).getByText('Complete')).toBeVisible()
  view.rerender(<ArticleFieldPreview fields={[]}/>)
  expect(screen.queryByText('First line')).toBeNull()
})
