import os
import dbus
import dbus.service as ds
import dbus.mainloop.glib
from gi.repository import GLib

assert os.environ['DBUS_SESSION_BUS_ADDRESS'] == 'unix:path=' + os.environ['XDG_RUNTIME_DIR'] + '/bus'
dbus.mainloop.glib.DBusGMainLoop(set_as_default=True)
bus = dbus.SessionBus()
name = ds.BusName('org.freedesktop.secrets', bus, do_not_queue=True)
root = '/org/freedesktop/secrets'
col = root + '/collection/login'
session = root + '/session/test'
I = 'org.freedesktop.Secret.'
P = 'org.freedesktop.DBus.Properties'
S = I + 'Service'
C = I + 'Collection'
T = I + 'Item'
items = {}
next_id = 0


class Obj(ds.Object):
    def __init__(self, path, props):
        super().__init__(bus, path)
        self.props = props

    @ds.method(P, in_signature='ss', out_signature='v')
    def Get(self, interface, key):
        return self.props[key]

    @ds.method(P, in_signature='s', out_signature='a{sv}')
    def GetAll(self, interface):
        return self.props


class Service(Obj):
    @ds.method(S, in_signature='sv', out_signature='vo')
    def OpenSession(self, algorithm, input):
        if algorithm != 'plain':
            raise dbus.exceptions.DBusException(
                'Plain test session only',
                name='org.freedesktop.DBus.Error.NotSupported',
            )
        return ('', session)

    @ds.method(S, in_signature='s', out_signature='o')
    def ReadAlias(self, alias):
        return col

    @ds.method(S, in_signature='a{ss}', out_signature='aoao')
    def SearchItems(self, attrs):
        return (
            [p for p, o in items.items() if attrs.items() <= o.props['Attributes'].items()],
            [],
        )

    @ds.method(S, in_signature='aoo', out_signature='a{o(oayays)}')
    def GetSecrets(self, paths, sess):
        return {p: items[p].secret for p in paths if p in items}

    @ds.method(S, in_signature='ao', out_signature='aoo')
    def Unlock(self, paths):
        return (paths, '/')


class Collection(Obj):
    @ds.method(C, in_signature='a{sv}(oayays)b', out_signature='oo')
    def CreateItem(self, props, secret, replace):
        global next_id
        attrs = dict(props.get(T + '.Attributes', {}))
        if replace:
            for existing_path, existing_obj in list(items.items()):
                if dict(existing_obj.props['Attributes']) == attrs:
                    existing_obj.props['Label'] = props[T + '.Label']
                    existing_obj.props['Modified'] = dbus.UInt64(1)
                    existing_obj.secret = secret
                    return existing_path, '/'
        path = col + '/i' + str(next_id)
        next_id += 1
        items[path] = Item(
            path,
            {
                'Label': props[T + '.Label'],
                'Attributes': props[T + '.Attributes'],
                'Locked': False,
                'Created': dbus.UInt64(1),
                'Modified': dbus.UInt64(1),
            },
        )
        items[path].secret = secret
        self.props['Items'].append(dbus.ObjectPath(path))
        return path, '/'

    @ds.method(C, in_signature='a{ss}', out_signature='ao')
    def SearchItems(self, attrs):
        return service.SearchItems(attrs)[0]


class Item(Obj):
    @ds.method(T, in_signature='o', out_signature='(oayays)')
    def GetSecret(self, sess):
        return self.secret

    @ds.method(T, in_signature='', out_signature='o')
    def Delete(self):
        path = self._object_path
        items.pop(path, None)
        if dbus.ObjectPath(path) in col_props['Items']:
            col_props['Items'].remove(dbus.ObjectPath(path))
        return '/'


class Session(Obj):
    @ds.method(I + 'Session', in_signature='', out_signature='')
    def Close(self):
        pass


service = Service(root, {'Collections': dbus.Array([dbus.ObjectPath(col)], signature='o')})
col_props = {
    'Label': 'Test',
    'Locked': False,
    'Items': dbus.Array([], signature='o'),
    'Created': dbus.UInt64(1),
    'Modified': dbus.UInt64(1),
}
objects = [
    Collection(col, col_props),
    Collection(root + '/aliases/default', col_props),
    Session(session, {}),
]
GLib.MainLoop().run()
