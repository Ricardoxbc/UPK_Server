import { Hono } from 'hono'
import { audit, clients, owners } from '../lib/db.js'
import { Layout } from './layout.js'
import { ClientRow, ClientsTable, loadClientStats, ownerHref } from './clientsPages.js'
import { Avatar, TabPanel, Tabs, plural } from './ui.js'
import { query, redirectWith, toObjectId, type PanelEnv } from './helpers.js'

/** Titulares: la persona dueña de varios clientes (una empresa o servidor por cliente.id). */
export const ownersPages = new Hono<PanelEnv>()

const text = (value: unknown, max: number) => String(value ?? '').trim().slice(0, max)

ownersPages.post('/', async (c) => {
  const form = await c.req.parseBody()
  const name = text(form.name, 100)
  if (!name) return redirectWith(c, '/panel/clients', 'error', 'Escriba el nombre del titular')
  const r = await owners().insertOne({ name, phone: text(form.phone, 40), notes: '', createdAt: new Date() })
  await audit(c.get('username'), 'owner.create', `${r.insertedId.toHexString()}: ${name}`)
  return redirectWith(c, ownerHref(r.insertedId), 'ok', `Titular ${name} agregado. Agregue sus clientes en «Agregar cliente».`)
})

ownersPages.get('/:id', async (c) => {
  const id = toObjectId(c.req.param('id'))
  const owner = id && (await owners().findOne({ _id: id }))
  if (!owner) return redirectWith(c, '/panel/clients', 'error', 'Titular no encontrado')
  const href = ownerHref(owner._id!)
  const list = await clients().find({ ownerId: owner._id }).sort({ clientId: 1 }).toArray()
  const stats = await loadClientStats(list)
  const free = await clients().find({ ownerId: { $in: [null] } }, { projection: { clientId: 1, name: 1 } })
    .sort({ clientId: 1 }).toArray()
  return c.html(
    <Layout title={`Titular · ${owner.name}`} username={c.get('username')} active="/panel/clients" ok={query(c, 'ok')} error={query(c, 'error')}>
      <p class="crumbs"><a href="/panel/clients">Clientes</a> › {owner.name}</p>
      <div class="head"><div class="who"><Avatar name={owner.name} big owner />
        <div><h1>{owner.name}</h1><small>Titular · {plural(list.length, 'cliente')}{owner.phone ? ` · ${owner.phone}` : ''}</small></div></div></div>
      <Tabs items={[['clientes', 'Clientes', list.length], ['datos', 'Datos y notas'], ['agregar', 'Agregar cliente']]} />

      <TabPanel id="clientes" first>
        <ClientsTable id="owner-clients">
          {list.length === 0 && <tr><td colspan={6} class="empty">Este titular aún no tiene clientes.</td></tr>}
          {list.map((cl) => <ClientRow cl={cl} stats={stats} />)}
        </ClientsTable>
        <p class="muted">Para quitar un cliente de este titular, abra su ficha, elija «Sin titular» y guarde.</p>
        {owner.notes && <div class="box"><h3>Notas</h3><pre>{owner.notes}</pre></div>}
      </TabPanel>

      <TabPanel id="datos">
        <form class="grid box" method="post" action={href}>
          <label>Nombre</label><input name="name" value={owner.name} required maxlength={100} />
          <label>Teléfono</label><input name="phone" value={owner.phone} maxlength={40} />
          <label>Notas</label><textarea name="notes" rows={4} maxlength={1000}>{owner.notes}</textarea>
          <span></span><div><button class="primary">Guardar</button></div>
        </form>
        <form method="post" action={`${href}/delete`} class="box actions between"
          onsubmit="return confirm('¿Eliminar este titular? Sus clientes no se borran: quedan sin titular.')">
          <div><b>Eliminar titular</b><div class="muted">Sus clientes no se borran: vuelven a aparecer sueltos en la lista de clientes.</div></div>
          <button class="danger">Eliminar titular</button>
        </form>
      </TabPanel>

      <TabPanel id="agregar">
        {free.length === 0
          ? <p class="muted">Todos los clientes ya tienen titular.</p>
          : (
            <form method="post" action={`${href}/clients`} class="actions box">
              <select name="clientId" required aria-label="Cliente sin titular">
                <option value="">Elegir cliente sin titular…</option>
                {free.map((cl) => <option value={cl.clientId}>{cl.clientId}{cl.name ? ` · ${cl.name}` : ''}</option>)}
              </select>
              <button class="primary">Agregar</button>
            </form>
          )}
      </TabPanel>
    </Layout>,
  )
})

ownersPages.post('/:id', async (c) => {
  const id = toObjectId(c.req.param('id'))
  if (!id) return redirectWith(c, '/panel/clients', 'error', 'Titular no encontrado')
  const form = await c.req.parseBody()
  const name = text(form.name, 100)
  if (!name) return redirectWith(c, ownerHref(id), 'error', 'Escriba el nombre del titular')
  const r = await owners().updateOne({ _id: id }, { $set: { name, phone: text(form.phone, 40), notes: text(form.notes, 1000) } })
  if (!r.matchedCount) return redirectWith(c, '/panel/clients', 'error', 'Titular no encontrado')
  await audit(c.get('username'), 'owner.update', `${id.toHexString()}: ${name}`)
  return redirectWith(c, ownerHref(id), 'ok', 'Titular guardado.')
})

/** Agrega al titular un cliente que no tiene otro titular. */
ownersPages.post('/:id/clients', async (c) => {
  const id = toObjectId(c.req.param('id'))
  const owner = id && (await owners().findOne({ _id: id }))
  if (!owner) return redirectWith(c, '/panel/clients', 'error', 'Titular no encontrado')
  const clientId = text((await c.req.parseBody()).clientId, 60)
  const r = await clients().updateOne({ clientId, ownerId: { $in: [null] } }, { $set: { ownerId: owner._id } })
  if (!r.matchedCount) return redirectWith(c, ownerHref(owner._id!), 'error', 'El cliente no existe o ya tiene titular')
  await audit(c.get('username'), 'owner.addClient', `${owner._id!.toHexString()}: ${clientId}`)
  return redirectWith(c, ownerHref(owner._id!), 'ok', `Cliente ${clientId} agregado a ${owner.name}.`)
})

ownersPages.post('/:id/delete', async (c) => {
  const id = toObjectId(c.req.param('id'))
  const owner = id && (await owners().findOne({ _id: id }))
  if (!owner) return redirectWith(c, '/panel/clients', 'error', 'Titular no encontrado')
  const r = await clients().updateMany({ ownerId: owner._id }, { $set: { ownerId: null } })
  await owners().deleteOne({ _id: owner._id })
  await audit(c.get('username'), 'owner.delete', `${owner._id!.toHexString()}: ${owner.name} (${r.modifiedCount} clientes sueltos)`)
  return redirectWith(c, '/panel/clients', 'ok', `Titular ${owner.name} eliminado; sus ${r.modifiedCount} cliente(s) quedaron sin titular.`)
})
